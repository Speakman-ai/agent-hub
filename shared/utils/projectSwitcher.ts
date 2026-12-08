/**
 * Project switcher logic shared by web, desktop and mobile: grouping by the
 * person's own labels (`GET /api/me/project-groups`), search, and where each
 * project lives.
 */

export interface ProjectGroupsWire {
  /** Labels in the person's display order. */
  labels: string[];
  /** Project id to label, for labelled projects only. */
  projects: Record<string, string>;
}

export const EMPTY_PROJECT_GROUPS: ProjectGroupsWire = { labels: [], projects: {} };

export const UNGROUPED_LABEL = 'Ungrouped';

export interface SwitcherProject {
  id: string;
  name?: string | null;
}

export interface ProjectGroupSection<P extends SwitcherProject> {
  /** Null for the Ungrouped section. */
  label: string | null;
  projects: P[];
}

/** A wire value from the server, with anything malformed dropped. */
export function normalizeProjectGroups(raw: unknown): ProjectGroupsWire {
  if (!raw || typeof raw !== 'object') return EMPTY_PROJECT_GROUPS;
  const r = raw as { labels?: unknown; projects?: unknown };
  const labels = Array.isArray(r.labels)
    ? r.labels.filter((l): l is string => typeof l === 'string' && l.trim().length > 0)
    : [];
  const projects: Record<string, string> = {};
  if (r.projects && typeof r.projects === 'object') {
    for (const [id, label] of Object.entries(r.projects as Record<string, unknown>)) {
      if (typeof label === 'string' && label.trim()) projects[id] = label;
    }
  }
  return { labels, projects };
}

export function matchesProjectQuery(project: SwitcherProject, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    String(project.name ?? '')
      .toLowerCase()
      .includes(q) || project.id.toLowerCase().includes(q)
  );
}

/**
 * Sections in the person's label order, then Ungrouped last. Projects keep
 * their incoming order inside a section. Empty sections are left out, so a
 * search that matches nothing returns an empty list. A label a project carries
 * but the order list misses (a stale response) goes after the ordered ones.
 */
export function groupProjectsByLabel<P extends SwitcherProject>(
  projects: readonly P[],
  groups: ProjectGroupsWire,
  query = '',
): ProjectGroupSection<P>[] {
  const byLabel = new Map<string, P[]>();
  const ungrouped: P[] = [];
  for (const project of projects) {
    if (!matchesProjectQuery(project, query)) continue;
    const label = groups.projects[project.id];
    if (!label) {
      ungrouped.push(project);
      continue;
    }
    const list = byLabel.get(label);
    if (list) list.push(project);
    else byLabel.set(label, [project]);
  }
  const order = [...groups.labels];
  for (const label of [...byLabel.keys()].sort((a, b) => a.localeCompare(b))) {
    if (!order.includes(label)) order.push(label);
  }
  const sections: ProjectGroupSection<P>[] = [];
  for (const label of order) {
    const list = byLabel.get(label);
    if (list?.length) sections.push({ label, projects: list });
  }
  if (ungrouped.length) sections.push({ label: null, projects: ungrouped });
  return sections;
}

/**
 * The full project order after moving `projectId` one place up (-1) or down
 * (1) within the switcher section it shows in: it trades places with its
 * neighbour there, and every other project keeps its slot. Null when it is
 * already at that end of its section.
 */
export function moveProjectInSection(
  projectIds: readonly string[],
  sectionIds: readonly string[],
  projectId: string,
  direction: -1 | 1,
): string[] | null {
  const neighbour = sectionIds[sectionIds.indexOf(projectId) + direction];
  if (!sectionIds.includes(projectId) || !neighbour) return null;
  const from = projectIds.indexOf(projectId);
  const to = projectIds.indexOf(neighbour);
  if (from < 0 || to < 0) return null;
  const next = projectIds.slice();
  next[from] = neighbour;
  next[to] = projectId;
  return next;
}

/**
 * Requests that rename a group: relabel each project in it, then put the new
 * label where the old one sat in the order.
 */
export function renameGroupRequests(
  groups: ProjectGroupsWire,
  from: string,
  to: string,
): Array<{ projectId: string; label: string } | { labels: string[] }> {
  const next = to.replace(/\s+/g, ' ').trim();
  if (!next || next === from) return [];
  const requests: Array<{ projectId: string; label: string } | { labels: string[] }> = [];
  for (const [projectId, label] of Object.entries(groups.projects)) {
    if (label === from) requests.push({ projectId, label: next });
  }
  if (!requests.length) return [];
  const labels: string[] = [];
  for (const label of groups.labels) {
    const mapped = label === from ? next : label;
    if (!labels.includes(mapped)) labels.push(mapped);
  }
  requests.push({ labels });
  return requests;
}

export type ProjectGatewayStatus = 'unknown' | 'ok' | 'offline' | 'signed_out';

export interface ProjectPlaceInput {
  remoteLink?: { hubUrl?: string | null; gateway?: boolean | null } | null;
}

export interface ProjectPlace {
  kind: 'computer' | 'hub';
  /** "This computer" or the Hub host. */
  label: string;
  /** Set when the project cannot be used right now. */
  unavailable: 'offline' | 'signed_out' | null;
  reason: string | null;
}

export const THIS_COMPUTER_LABEL = 'This computer';

export function hubHost(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host || null;
  } catch {
    return url.replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '') || null;
  }
}

/**
 * Where a project lives. In the desktop app's local UI a project is on this
 * computer unless its data lives on a Hub (`remoteLink.gateway`); then the
 * gateway's status says whether that Hub can be used. Anywhere else the app
 * talks to one Hub, so every project lives on `currentHost`.
 */
export function projectPlace(
  project: ProjectPlaceInput,
  opts: {
    desktopLocal: boolean;
    currentHost: string;
    gateway?: { status: ProjectGatewayStatus; hub: string | null } | null;
  },
): ProjectPlace {
  if (!opts.desktopLocal) {
    return { kind: 'hub', label: opts.currentHost, unavailable: null, reason: null };
  }
  if (!project.remoteLink?.gateway) {
    return { kind: 'computer', label: THIS_COMPUTER_LABEL, unavailable: null, reason: null };
  }
  const host = opts.gateway?.hub || hubHost(project.remoteLink.hubUrl) || 'Hub';
  const status = opts.gateway?.status;
  if (status === 'offline') {
    return { kind: 'hub', label: host, unavailable: 'offline', reason: `${host} is offline` };
  }
  if (status === 'signed_out') {
    return {
      kind: 'hub',
      label: host,
      unavailable: 'signed_out',
      reason: `${host} rejected this computer's sign-in`,
    };
  }
  return { kind: 'hub', label: host, unavailable: null, reason: null };
}

/**
 * The organization the rest of the app should scope to once a project is
 * chosen: the first organization it is linked to, or `independent`. Null when
 * there are no organizations.
 */
export function organizationForProject(
  projectId: string,
  organizations: readonly { id: string }[],
  links: Record<string, readonly { id: string }[] | undefined>,
): string | null {
  if (!organizations.length) return null;
  for (const org of organizations) {
    if ((links[org.id] || []).some((p) => p.id === projectId)) return org.id;
  }
  return 'independent';
}

export type ProjectGroupsRequest =
  | { projectId: string; label: string | null }
  | { labels: string[] };

/**
 * Serializes group edits. Each edit builds its requests from the groups as
 * they stand when its turn comes (after every earlier edit landed), so a
 * rename never relabels a project a later edit already moved, and a slow
 * response can never replace a newer state. Reads started before or during
 * an edit should be dropped: compare `version()` before and after, and skip
 * while `pending()`.
 */
export function createProjectGroupsWriter(opts: {
  put: (body: ProjectGroupsRequest) => Promise<unknown>;
  getGroups: () => ProjectGroupsWire;
  onSaved: (groups: ProjectGroupsWire) => void;
  onError: (err: unknown) => void;
  /**
   * The server's current groups. Called after a failed request, before the
   * next edit runs, so that edit never builds from a guess about which of
   * the earlier requests landed.
   */
  reload?: () => Promise<unknown>;
}) {
  let tail: Promise<void> = Promise.resolve();
  let pending = 0;
  let version = 0;
  return {
    pending: () => pending > 0,
    version: () => version,
    run(build: (groups: ProjectGroupsWire) => ProjectGroupsRequest[]): Promise<void> {
      pending += 1;
      version += 1;
      const job = tail.then(async () => {
        try {
          // Each request commits on its own, so publish each answer: a later
          // failure must not hide the ones that already landed.
          for (const body of build(opts.getGroups())) {
            opts.onSaved(normalizeProjectGroups(await opts.put(body)));
          }
        } catch (err) {
          opts.onError(err);
          if (opts.reload) {
            try {
              opts.onSaved(normalizeProjectGroups(await opts.reload()));
            } catch {
              // Keep the answers already published.
            }
          }
        } finally {
          pending -= 1;
          version += 1;
        }
      });
      tail = job;
      return job;
    },
  };
}
