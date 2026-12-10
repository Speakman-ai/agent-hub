import {
  groupProjectsByLabel,
  hubHost,
  matchesProjectQuery,
  type ProjectGroupSection,
  type ProjectGroupsWire,
} from '@shared/utils/projectSwitcher';
import { normalizeHubUrl } from './addProjectFromHub';
import type { HubGatewayProjectState } from './hubGatewayStatus';

/**
 * The desktop app's project picker: one list sectioned by server. Local
 * projects first, then one section per Hub with its sign-in state. Each
 * section nests the person's group labels the same way the flat list does.
 */

export interface HubSectionProject {
  id: string;
  name?: string | null;
  remoteLink?: { hubId?: string | null; hubUrl?: string | null; gateway?: boolean | null } | null;
}

/** A sign-in saved on this computer (`GET /api/local/remote-hubs`). */
export interface SavedHubSignIn {
  id: string;
  url: string;
  label?: string | null;
  status: 'ok' | 'signed_out' | 'unreachable';
}

/** What the Hub header shows. `unknown` before anything was learned about it. */
export type HubHeaderStatus = 'signed_in' | 'offline' | 'signed_out' | 'unknown';

/** Why a Hub project cannot be used right now. */
export type HubProjectMarker = 'signed_out' | 'offline';

export interface HubSectionHub {
  /** Normalized Hub URL; stable across renders. */
  key: string;
  url: string;
  /** Id of the saved sign-in, null when this computer has none. */
  hubId: string | null;
  /** The saved label, else the host. */
  label: string;
  status: HubHeaderStatus;
}

export interface ProjectHubSection<P extends HubSectionProject> {
  kind: 'local' | 'hub';
  key: string;
  hub: HubSectionHub | null;
  groups: ProjectGroupSection<P>[];
  /** Every project in the section, ignoring the search. */
  total: number;
}

export interface ProjectHubSectionsResult<P extends HubSectionProject> {
  sections: ProjectHubSection<P>[];
  markers: Record<string, HubProjectMarker>;
}

export const LOCAL_SECTION_KEY = 'local';

function hubKey(url: string | null | undefined): string | null {
  if (!url) return null;
  return normalizeHubUrl(url) ?? url.trim().toLowerCase();
}

function hubLabel(url: string, label?: string | null): string {
  const saved = label?.trim();
  const host = hubHost(url) ?? url;
  if (saved && hubKey(saved) !== hubKey(url)) return saved;
  return host;
}

/**
 * Whether the gateway saw the Hub refuse the key of `saved` itself. The
 * gateway reports a rejected key before the saved record is updated, so this
 * marks the Hub at once; a rejection of a key a new sign-in has replaced names
 * the old sign-in's id and leaves the new one alone.
 */
export function gatewayRejectedSignIn(
  saved: Pick<SavedHubSignIn, 'id'>,
  state: HubGatewayProjectState | null,
): boolean {
  return state?.status === 'signed_out' && !!state.rejectedSignIns?.includes(saved.id);
}

/**
 * The header status of a Hub. The saved sign-in decides signed in or out,
 * except that a gateway `signed_out` for any of its projects that names this
 * sign-in's key marks the whole Hub signed out (the saved record catches up a
 * moment later). Offline comes from the gateway's live view, or from the
 * saved record when no project has reached the Hub since.
 */
function headerStatus(
  saved: SavedHubSignIn | null,
  hubsKnown: boolean,
  states: Array<HubGatewayProjectState | null>,
): HubHeaderStatus {
  const anyOk = states.some((s) => s?.status === 'ok');
  const anyOffline = states.some((s) => s?.status === 'offline');
  if (saved) {
    if (saved.status === 'signed_out') return 'signed_out';
    if (states.some((s) => gatewayRejectedSignIn(saved, s))) return 'signed_out';
    if (!anyOk && (anyOffline || saved.status === 'unreachable')) return 'offline';
    return 'signed_in';
  }
  // A project links a Hub this computer has no sign-in for.
  if (hubsKnown) return 'signed_out';
  if (states.some((s) => s?.status === 'signed_out')) return 'signed_out';
  if (!anyOk && anyOffline) return 'offline';
  return anyOk ? 'signed_in' : 'unknown';
}

/**
 * Sections in display order: Local, then saved Hubs in their saved order,
 * then Hubs only a project names (by label). Search filters projects across
 * every section and drops a section left empty, except a Hub whose own name
 * matches. Without a search a Hub with no projects keeps its header, so it can
 * offer to add one. Projects keep their incoming order within a label group.
 *
 * `hubs` is null while the saved sign-ins are not known; Hub status then
 * comes from the gateway alone.
 */
export function buildProjectHubSections<P extends HubSectionProject>(input: {
  projects: readonly P[];
  hubs: readonly SavedHubSignIn[] | null;
  gateway: (projectId: string) => HubGatewayProjectState | null;
  groups: ProjectGroupsWire;
  query?: string;
}): ProjectHubSectionsResult<P> {
  const { projects, groups, gateway } = input;
  const query = input.query ?? '';
  const saved = input.hubs ?? [];
  const local: P[] = [];
  const byHub = new Map<string, { url: string; saved: SavedHubSignIn | null; projects: P[] }>();

  for (const hub of saved) {
    const key = hubKey(hub.url);
    if (key && !byHub.has(key)) byHub.set(key, { url: hub.url, saved: hub, projects: [] });
  }
  const savedById = new Map(saved.map((h) => [h.id, h]));
  const unsavedKeys: string[] = [];

  for (const project of projects) {
    const link = project.remoteLink;
    if (!link?.gateway) {
      local.push(project);
      continue;
    }
    const byId = link.hubId ? savedById.get(link.hubId) : undefined;
    const key = hubKey(byId?.url ?? link.hubUrl) ?? hubKey(gateway(project.id)?.hub);
    if (!key) {
      local.push(project);
      continue;
    }
    let entry = byHub.get(key);
    if (!entry) {
      const url = link.hubUrl || byId?.url || key;
      entry = { url, saved: null, projects: [] };
      byHub.set(key, entry);
      unsavedKeys.push(key);
    }
    entry.projects.push(project);
  }

  const markers: Record<string, HubProjectMarker> = {};
  const sections: ProjectHubSection<P>[] = [];
  const localGroups = groupProjectsByLabel(local, groups, query);
  if (localGroups.length) {
    sections.push({
      kind: 'local',
      key: LOCAL_SECTION_KEY,
      hub: null,
      groups: localGroups,
      total: local.length,
    });
  }

  const savedKeys = [...byHub.keys()].filter((k) => !unsavedKeys.includes(k));
  const orderedUnsaved = unsavedKeys.slice().sort((a, b) => {
    const la = hubLabel(byHub.get(a)!.url);
    const lb = hubLabel(byHub.get(b)!.url);
    return la.localeCompare(lb);
  });

  for (const key of [...savedKeys, ...orderedUnsaved]) {
    const entry = byHub.get(key)!;
    const states = entry.projects.map((p) => gateway(p.id));
    const status = headerStatus(entry.saved, input.hubs !== null, states);
    const hub: HubSectionHub = {
      key,
      url: entry.saved?.url ?? entry.url,
      hubId: entry.saved?.id ?? null,
      label: hubLabel(entry.saved?.url ?? entry.url, entry.saved?.label),
      status,
    };
    entry.projects.forEach((p, i) => {
      if (status === 'signed_out') markers[p.id] = 'signed_out';
      else if (status === 'offline' || states[i]?.status === 'offline') markers[p.id] = 'offline';
    });
    const hubGroups = groupProjectsByLabel(entry.projects, groups, query);
    const nameMatches =
      query.trim() !== '' && matchesProjectQuery({ id: hub.url, name: hub.label }, query);
    const keep = query.trim() ? hubGroups.length > 0 || nameMatches : true;
    if (keep) {
      sections.push({ kind: 'hub', key, hub, groups: hubGroups, total: entry.projects.length });
    }
  }
  return { sections, markers };
}

/** Project ids of the label group `projectId` is in, within its section (search ignored). */
export function labelGroupIdsOf<P extends HubSectionProject>(
  sections: readonly ProjectHubSection<P>[],
  projectId: string,
): string[] {
  for (const section of sections) {
    for (const group of section.groups) {
      if (group.projects.some((p) => p.id === projectId)) return group.projects.map((p) => p.id);
    }
  }
  return [];
}
