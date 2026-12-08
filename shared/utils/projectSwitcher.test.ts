import { describe, expect, it, vi } from 'vitest';
import {
  EMPTY_PROJECT_GROUPS,
  createProjectGroupsWriter,
  type ProjectGroupsWire,
  groupProjectsByLabel,
  moveProjectInSection,
  normalizeProjectGroups,
  organizationForProject,
  projectPlace,
  renameGroupRequests,
} from './projectSwitcher';

const projects = [
  { id: 'a', name: 'Alpha' },
  { id: 'b', name: 'Beta' },
  { id: 'c', name: 'Gamma' },
  { id: 'd', name: 'Delta' },
];

describe('groupProjectsByLabel', () => {
  it('orders groups by the label order with Ungrouped last', () => {
    const sections = groupProjectsByLabel(projects, {
      labels: ['Work', 'Home'],
      projects: { a: 'Home', b: 'Work', d: 'Home' },
    });
    expect(sections.map((s) => s.label)).toEqual(['Work', 'Home', null]);
    expect(sections[1].projects.map((p) => p.id)).toEqual(['a', 'd']);
    expect(sections[2].projects.map((p) => p.id)).toEqual(['c']);
  });

  it('appends labels missing from the order list and skips empty groups', () => {
    const sections = groupProjectsByLabel(projects, {
      labels: ['Gone', 'Work'],
      projects: { a: 'Zed', b: 'Work', c: 'Apple' },
    });
    expect(sections.map((s) => s.label)).toEqual(['Work', 'Apple', 'Zed', null]);
  });

  it('filters by search and returns nothing when nothing matches', () => {
    const groups = { labels: ['Work'], projects: { a: 'Work' } };
    expect(groupProjectsByLabel(projects, groups, 'gam')).toEqual([
      { label: null, projects: [{ id: 'c', name: 'Gamma' }] },
    ]);
    expect(groupProjectsByLabel(projects, groups, 'zzz')).toEqual([]);
    expect(groupProjectsByLabel([], groups)).toEqual([]);
  });

  it('keeps local and Hub projects in the same group', () => {
    const mixed = [
      { id: 'local', name: 'Local' },
      { id: 'hub', name: 'Linked', remoteLink: { gateway: true, hubUrl: 'https://hub.x' } },
    ];
    const sections = groupProjectsByLabel(mixed, {
      labels: ['Client'],
      projects: { local: 'Client', hub: 'Client' },
    });
    expect(sections).toHaveLength(1);
    expect(sections[0].projects.map((p) => p.id)).toEqual(['local', 'hub']);
  });
});

describe('normalizeProjectGroups', () => {
  it('drops malformed values', () => {
    expect(normalizeProjectGroups(null)).toEqual({ labels: [], projects: {} });
    expect(normalizeProjectGroups({ labels: ['A', 3, ' '], projects: { x: 'A', y: 5 } })).toEqual({
      labels: ['A'],
      projects: { x: 'A' },
    });
  });
});

describe('renameGroupRequests', () => {
  it('relabels every project in the group and keeps its position', () => {
    expect(
      renameGroupRequests(
        { labels: ['Work', 'Home'], projects: { a: 'Home', b: 'Work', c: 'Work' } },
        'Work',
        ' Clients ',
      ),
    ).toEqual([
      { projectId: 'b', label: 'Clients' },
      { projectId: 'c', label: 'Clients' },
      { labels: ['Clients', 'Home'] },
    ]);
  });

  it('merges into an existing label and ignores no-op renames', () => {
    const groups = { labels: ['Work', 'Home'], projects: { a: 'Home', b: 'Work' } };
    expect(renameGroupRequests(groups, 'Work', 'Home')).toEqual([
      { projectId: 'b', label: 'Home' },
      { labels: ['Home'] },
    ]);
    expect(renameGroupRequests(groups, 'Work', 'Work')).toEqual([]);
    expect(renameGroupRequests(groups, 'Work', '  ')).toEqual([]);
  });
});

describe('projectPlace', () => {
  const linked = { remoteLink: { gateway: true, hubUrl: 'https://hub.example.com/base' } };

  it('says This computer for a desktop project without a Hub', () => {
    expect(projectPlace({}, { desktopLocal: true, currentHost: 'localhost:3051' })).toMatchObject({
      kind: 'computer',
      label: 'This computer',
      unavailable: null,
    });
    expect(
      projectPlace(
        { remoteLink: { hubUrl: 'https://hub.example.com', gateway: false } },
        { desktopLocal: true, currentHost: 'x' },
      ).kind,
    ).toBe('computer');
  });

  it('names the Hub host for a linked project', () => {
    expect(projectPlace(linked, { desktopLocal: true, currentHost: 'x' })).toMatchObject({
      kind: 'hub',
      label: 'hub.example.com',
      unavailable: null,
    });
  });

  it('reports offline and rejected sign-in from the gateway status', () => {
    const offline = projectPlace(linked, {
      desktopLocal: true,
      currentHost: 'x',
      gateway: { status: 'offline', hub: 'hub.gw' },
    });
    expect(offline).toMatchObject({ unavailable: 'offline', label: 'hub.gw' });
    expect(offline.reason).toContain('offline');
    const signedOut = projectPlace(linked, {
      desktopLocal: true,
      currentHost: 'x',
      gateway: { status: 'signed_out', hub: null },
    });
    expect(signedOut).toMatchObject({ unavailable: 'signed_out', label: 'hub.example.com' });
    expect(signedOut.reason).toContain('sign-in');
  });

  it('uses the current host on the web', () => {
    expect(projectPlace(linked, { desktopLocal: false, currentHost: 'hub.acme.io' })).toEqual({
      kind: 'hub',
      label: 'hub.acme.io',
      unavailable: null,
      reason: null,
    });
  });
});

describe('organizationForProject', () => {
  const orgs = [{ id: 'o1' }, { id: 'o2' }];
  const links = { o1: [{ id: 'a' }], o2: [{ id: 'b' }, { id: 'a' }] };

  it('picks the first organization the project is linked to', () => {
    expect(organizationForProject('a', orgs, links)).toBe('o1');
    expect(organizationForProject('b', orgs, links)).toBe('o2');
  });

  it('falls back to independent, or null without organizations', () => {
    expect(organizationForProject('z', orgs, links)).toBe('independent');
    expect(organizationForProject('a', [], links)).toBeNull();
  });
});

describe('createProjectGroupsWriter', () => {
  function fakeServer(initial: ProjectGroupsWire) {
    let state = initial;
    const calls: unknown[] = [];
    const gates: Array<() => void> = [];
    const put = (body: any) => {
      calls.push(body);
      return new Promise<ProjectGroupsWire>((resolve) => {
        gates.push(() => {
          if ('projectId' in body) {
            const projects = { ...state.projects };
            if (body.label) projects[body.projectId] = body.label;
            else delete projects[body.projectId];
            const used = new Set(Object.values(projects));
            const labels = [...state.labels, ...used].filter(
              (l, i, all) => used.has(l) && all.indexOf(l) === i,
            );
            state = { labels, projects };
          } else {
            state = { ...state, labels: body.labels };
          }
          resolve(state);
        });
      });
    };
    const release = async () => {
      while (gates.length) {
        gates.shift()!();
        await new Promise((r) => setTimeout(r, 0));
      }
    };
    return { put, calls, release };
  }

  it('runs a removal queued during a rename after it, so the removal wins', async () => {
    let groups: ProjectGroupsWire = { labels: ['Work'], projects: { a: 'Work', b: 'Work' } };
    const server = fakeServer(groups);
    const writer = createProjectGroupsWriter({
      put: server.put,
      getGroups: () => groups,
      onSaved: (g) => {
        groups = g;
      },
      onError: (err) => {
        throw err;
      },
    });
    const v0 = writer.version();
    const rename = writer.run((g) => renameGroupRequests(g, 'Work', 'Clients'));
    const remove = writer.run(() => [{ projectId: 'b', label: null }]);
    expect(writer.pending()).toBe(true);
    expect(writer.version()).not.toBe(v0);
    await server.release();
    await server.release();
    await Promise.all([rename, remove]);
    expect(writer.pending()).toBe(false);
    expect(groups).toEqual({ labels: ['Clients'], projects: { a: 'Clients' } });
    expect(server.calls.at(-1)).toEqual({ projectId: 'b', label: null });
  });

  it('builds a later edit from the groups the earlier edit saved', async () => {
    let groups: ProjectGroupsWire = { labels: ['Work'], projects: { a: 'Work' } };
    const server = fakeServer(groups);
    const writer = createProjectGroupsWriter({
      put: server.put,
      getGroups: () => groups,
      onSaved: (g) => {
        groups = g;
      },
      onError: () => undefined,
    });
    const first = writer.run(() => [{ projectId: 'b', label: 'Work' }]);
    const second = writer.run((g) => renameGroupRequests(g, 'Work', 'Clients'));
    await server.release();
    await server.release();
    await server.release();
    await Promise.all([first, second]);
    expect(groups.projects).toEqual({ a: 'Clients', b: 'Clients' });
  });

  it('reports a failed edit and keeps running later ones', async () => {
    const onError = vi.fn();
    let n = 0;
    const writer = createProjectGroupsWriter({
      put: async () => {
        n += 1;
        if (n === 1) throw new Error('boom');
        return { labels: [], projects: {} };
      },
      getGroups: () => EMPTY_PROJECT_GROUPS,
      onSaved: () => undefined,
      onError,
    });
    await writer.run(() => [{ projectId: 'a', label: 'X' }]);
    await writer.run(() => [{ projectId: 'a', label: null }]);
    expect(onError).toHaveBeenCalledOnce();
    expect(n).toBe(2);
    expect(writer.pending()).toBe(false);
  });

  it('keeps requests that landed before a later one failed and reloads before the next edit', async () => {
    let server: ProjectGroupsWire = {
      labels: ['Work'],
      projects: { a: 'Work', b: 'Work', c: 'Work' },
    };
    let groups = server;
    const seen: string[] = [];
    const writer = createProjectGroupsWriter({
      put: async (body: any) => {
        if ('projectId' in body && body.projectId === 'b') throw new Error('boom');
        if ('projectId' in body) {
          server = {
            labels: [...new Set([...server.labels, body.label])],
            projects: { ...server.projects, [body.projectId]: body.label },
          };
        }
        return server;
      },
      getGroups: () => groups,
      onSaved: (g) => {
        groups = g;
      },
      onError: () => undefined,
      reload: async () => {
        seen.push('reload');
        return server;
      },
    });
    const rename = writer.run((g) => renameGroupRequests(g, 'Work', 'Clients'));
    const next = writer.run((g) => {
      seen.push(`next saw a=${g.projects.a}`);
      return [];
    });
    await Promise.all([rename, next]);
    expect(groups.projects.a).toBe('Clients');
    expect(groups.projects.b).toBe('Work');
    expect(seen).toEqual(['reload', 'next saw a=Clients']);
  });
});

describe('moveProjectInSection', () => {
  it('swaps with the neighbour in its section and leaves other projects in place', () => {
    expect(moveProjectInSection(['a', 'b', 'c', 'd'], ['a', 'c'], 'c', -1)).toEqual([
      'c',
      'b',
      'a',
      'd',
    ]);
    expect(moveProjectInSection(['a', 'b', 'c', 'd'], ['a', 'c'], 'a', 1)).toEqual([
      'c',
      'b',
      'a',
      'd',
    ]);
  });

  it('returns null at the ends of a section', () => {
    expect(moveProjectInSection(['a', 'b'], ['a', 'b'], 'a', -1)).toBeNull();
    expect(moveProjectInSection(['a', 'b'], ['a', 'b'], 'b', 1)).toBeNull();
  });
});
