import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildProjectHubSections,
  labelGroupIdsOf,
  type HubSectionProject,
  type SavedHubSignIn,
} from './projectHubSections';
import {
  applyHubGatewayStatus,
  clearHubSignedOut,
  hubGatewaySeedToken,
  hubGatewayState,
  resetHubGatewayStatusesForTest,
  seedHubGatewayStatuses,
  type HubGatewayProjectState,
} from './hubGatewayStatus';

const A = 'https://hub.acme-corp.dev';
const B = 'https://other-hub.io';

const projects: HubSectionProject[] = [
  { id: 'agent-hub', name: 'agent-hub', remoteLink: { gateway: true, hubId: 'h1', hubUrl: A } },
  { id: 'my-scripts', name: 'my-scripts' },
  { id: 'infra', name: 'infra', remoteLink: { gateway: true, hubId: 'h2', hubUrl: B } },
  { id: 'billing', name: 'billing', remoteLink: { gateway: true, hubUrl: `${A}/` } },
  { id: 'site-redo', name: 'site-redo' },
  // Linked to a Hub, but its data lives on this computer.
  { id: 'linked-local', name: 'linked-local', remoteLink: { hubId: 'h1', hubUrl: A } },
];

const hubs: SavedHubSignIn[] = [
  { id: 'h1', url: A, label: 'hub.acme-corp.dev', status: 'ok' },
  { id: 'h2', url: B, label: '', status: 'signed_out' },
];

const none = () => null;
const noGroups = { labels: [], projects: {} };

function build(
  opts: {
    hubs?: SavedHubSignIn[] | null;
    gateway?: (id: string) => HubGatewayProjectState | null;
    groups?: { labels: string[]; projects: Record<string, string> };
    query?: string;
    projects?: HubSectionProject[];
  } = {},
) {
  return buildProjectHubSections({
    projects: opts.projects ?? projects,
    hubs: opts.hubs === undefined ? hubs : opts.hubs,
    gateway: opts.gateway ?? none,
    groups: opts.groups ?? noGroups,
    query: opts.query,
  });
}

const ids = (section: { groups: Array<{ projects: Array<{ id: string }> }> }) =>
  section.groups.flatMap((g) => g.projects.map((p) => p.id));

describe('buildProjectHubSections', () => {
  it('puts Local first, then each Hub in saved order with its projects', () => {
    const { sections } = build();
    expect(sections.map((s) => s.kind)).toEqual(['local', 'hub', 'hub']);
    expect(ids(sections[0])).toEqual(['my-scripts', 'site-redo', 'linked-local']);
    expect(sections[1].hub).toMatchObject({ label: 'hub.acme-corp.dev', status: 'signed_in' });
    // Matched by saved id and by URL (trailing slash ignored).
    expect(ids(sections[1])).toEqual(['agent-hub', 'billing']);
    expect(sections[2].hub).toMatchObject({ label: 'other-hub.io', hubId: 'h2' });
    expect(ids(sections[2])).toEqual(['infra']);
  });

  it('uses a saved label over the host', () => {
    const { sections } = build({ hubs: [{ ...hubs[0], label: 'Work' }, hubs[1]] });
    expect(sections[1].hub?.label).toBe('Work');
  });

  it('marks a signed-out Hub and every project on it', () => {
    const { sections, markers } = build();
    expect(sections[2].hub?.status).toBe('signed_out');
    expect(markers).toEqual({ infra: 'signed_out' });
  });

  it('lets a fresh sign-in win over a stale gateway signed_out', () => {
    const { markers, sections } = build({
      gateway: (id) =>
        id === 'agent-hub' ? { status: 'signed_out', hub: 'hub.acme-corp.dev' } : null,
    });
    expect(sections[1].hub?.status).toBe('signed_in');
    expect(markers['agent-hub']).toBeUndefined();
  });

  describe('saved sign-in against a gateway sign-out', () => {
    // A new sign-in replaces the record with a new id.
    const signedIn = (id = 'h1'): SavedHubSignIn[] => [{ ...hubs[0], id }, hubs[1]];
    const live = (id = 'h1') => build({ hubs: signedIn(id), gateway: hubGatewayState });

    beforeEach(() => resetHubGatewayStatusesForTest());
    afterEach(() => resetHubGatewayStatusesForTest());

    it('marks the whole Hub when the gateway saw its saved key rejected', () => {
      // One project is enough: the key is the Hub's, not the project's.
      applyHubGatewayStatus('agent-hub', 'signed_out', ['h1']);
      const { sections, markers } = live();
      expect(sections[1].hub?.status).toBe('signed_out');
      expect(markers).toMatchObject({ 'agent-hub': 'signed_out', billing: 'signed_out' });
    });

    it('marks it from a seeded project list', () => {
      seedHubGatewayStatuses(
        [
          {
            projectId: 'billing',
            status: 'signed_out',
            hub: 'hub.acme-corp.dev',
            rejectedSignIns: ['h1'],
          },
        ],
        hubGatewaySeedToken(),
      );
      const { sections, markers } = live();
      expect(sections[1].hub?.status).toBe('signed_out');
      expect(markers['agent-hub']).toBe('signed_out');
    });

    it('clears the markers once a new sign-in replaces the rejected key', () => {
      applyHubGatewayStatus('agent-hub', 'signed_out', ['h1']);
      const { sections, markers } = live('h1-new');
      expect(sections[1].hub?.status).toBe('signed_in');
      expect(markers['agent-hub']).toBeUndefined();
      expect(markers.billing).toBeUndefined();
    });

    it('stays signed in when a list requested after the sign-in still holds the old rejection', () => {
      applyHubGatewayStatus('agent-hub', 'signed_out', ['h1']);
      clearHubSignedOut('hub.acme-corp.dev');
      // The gateway has not reconnected with the new key yet.
      seedHubGatewayStatuses(
        [
          {
            projectId: 'agent-hub',
            status: 'signed_out',
            hub: 'hub.acme-corp.dev',
            rejectedSignIns: ['h1'],
          },
        ],
        hubGatewaySeedToken(),
      );
      expect(live('h1-new').sections[1].hub?.status).toBe('signed_in');
    });

    it('marks the Hub again when the new key is rejected with no ok between', () => {
      applyHubGatewayStatus('agent-hub', 'signed_out', ['h1']);
      expect(live('h1-new').sections[1].hub?.status).toBe('signed_in');
      applyHubGatewayStatus('agent-hub', 'signed_out', ['h1', 'h1-new']);
      expect(live('h1-new').sections[1].hub?.status).toBe('signed_out');
    });

    it('leaves the saved record in charge when the gateway does not name a key', () => {
      applyHubGatewayStatus('agent-hub', 'signed_out');
      expect(live().sections[1].hub?.status).toBe('signed_in');
    });

    it('leaves an offline project as offline', () => {
      applyHubGatewayStatus('agent-hub', 'offline');
      applyHubGatewayStatus('billing', 'ok');
      const { sections, markers } = live();
      expect(sections[1].hub?.status).toBe('signed_in');
      expect(markers['agent-hub']).toBe('offline');
      expect(markers.billing).toBeUndefined();
    });
  });

  it('marks offline Hubs and offline projects', () => {
    const offline = build({
      gateway: (id) =>
        id === 'agent-hub' || id === 'billing' ? { status: 'offline', hub: null } : null,
    });
    expect(offline.sections[1].hub?.status).toBe('offline');
    expect(offline.markers).toMatchObject({ 'agent-hub': 'offline', billing: 'offline' });

    const partly = build({
      gateway: (id) =>
        id === 'agent-hub' ? { status: 'offline', hub: null } : { status: 'ok', hub: null },
    });
    expect(partly.sections[1].hub?.status).toBe('signed_in');
    expect(partly.markers['agent-hub']).toBe('offline');
    expect(partly.markers.billing).toBeUndefined();

    const unreachable = build({ hubs: [{ ...hubs[0], status: 'unreachable' }, hubs[1]] });
    expect(unreachable.sections[1].hub?.status).toBe('offline');
  });

  it('gives a Hub only a project names its own section, signed out', () => {
    const { sections, markers } = build({
      projects: [
        ...projects,
        { id: 'stray', name: 'stray', remoteLink: { gateway: true, hubUrl: 'https://zeta.dev' } },
      ],
    });
    expect(sections.at(-1)?.hub).toMatchObject({
      label: 'zeta.dev',
      hubId: null,
      status: 'signed_out',
    });
    expect(markers.stray).toBe('signed_out');
  });

  it('reads status from the gateway while saved sign-ins are unknown', () => {
    const { sections } = build({
      hubs: null,
      gateway: (id) => (id === 'infra' ? { status: 'signed_out', hub: null } : null),
    });
    expect(sections.map((s) => s.hub?.status ?? 'local')).toEqual([
      'local',
      'unknown',
      'signed_out',
    ]);
  });

  it('keeps a header for a Hub with no projects', () => {
    const { sections } = build({
      hubs: [...hubs, { id: 'h3', url: 'https://empty.io', label: 'empty.io', status: 'ok' }],
    });
    const empty = sections.at(-1)!;
    expect(empty).toMatchObject({ kind: 'hub', total: 0, groups: [] });
    expect(empty.hub).toMatchObject({ label: 'empty.io', status: 'signed_in' });
  });

  it('nests group labels inside each section', () => {
    const groups = {
      labels: ['Client'],
      projects: { 'my-scripts': 'Client', billing: 'Client' } as Record<string, string>,
    };
    const { sections } = build({ groups });
    expect(sections[0].groups.map((g) => [g.label, g.projects.map((p) => p.id)])).toEqual([
      ['Client', ['my-scripts']],
      [null, ['site-redo', 'linked-local']],
    ]);
    expect(sections[1].groups.map((g) => [g.label, g.projects.map((p) => p.id)])).toEqual([
      ['Client', ['billing']],
      [null, ['agent-hub']],
    ]);
    expect(sections[2].groups.map((g) => g.label)).toEqual([null]);
  });

  it('searches across sections and drops sections left empty', () => {
    const { sections } = build({
      query: 'i',
      hubs: [...hubs, { id: 'h3', url: 'https://empty.io', label: '', status: 'ok' }],
    });
    // The empty Hub has no projects but stays: its name matches.
    expect(sections.map((s) => s.hub?.label ?? 'local')).toEqual([
      'local',
      'hub.acme-corp.dev',
      'other-hub.io',
      'empty.io',
    ]);

    const narrow = build({ query: 'infra' });
    expect(narrow.sections.map((s) => s.key)).toEqual([B]);
    expect(ids(narrow.sections[0])).toEqual(['infra']);

    const byHubName = build({ query: 'other-hub' });
    expect(byHubName.sections.map((s) => s.hub?.label)).toEqual(['other-hub.io']);
    expect(byHubName.sections[0].groups).toEqual([]);

    expect(build({ query: 'zzz' }).sections).toEqual([]);
  });

  it('reorders only within the label group inside a section', () => {
    const groups = { labels: ['Client'], projects: { 'my-scripts': 'Client', billing: 'Client' } };
    const { sections } = build({ groups });
    expect(labelGroupIdsOf(sections, 'site-redo')).toEqual(['site-redo', 'linked-local']);
    expect(labelGroupIdsOf(sections, 'billing')).toEqual(['billing']);
    expect(labelGroupIdsOf(sections, 'agent-hub')).toEqual(['agent-hub']);
  });
});
