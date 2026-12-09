import { EMPTY_PROJECT_GROUPS } from '@shared/utils/projectSwitcher';
import type { RemoteHubWire } from './api';
import { normalizeHubUrl } from './addProjectFromHub';
import {
  hubGatewaySeedToken,
  hubGatewayState,
  seedHubGatewayStatuses,
  type HubGatewayProjectState,
} from './hubGatewayStatus';
import {
  buildProjectHubSections,
  type HubProjectMarker,
  type HubSectionProject,
  type SavedHubSignIn,
} from './projectHubSections';

/**
 * The desktop app at launch: never open on a project whose Hub is signed out
 * or offline. Such a project is kept as pending and reopened once its Hub
 * can be used again; meanwhile the most recently used local project opens,
 * or the start screen when there is none.
 */

export type StartupProject = HubSectionProject & {
  agents?: ReadonlyArray<{ id: string; active?: boolean }>;
};

export type StartupProjectChoice =
  /**
   * Open `projectId` (null: no project to prefer, the usual default applies).
   * `restored`: it is the Hub project an earlier launch fell back from.
   */
  | { kind: 'open'; projectId: string | null; restored?: boolean }
  /** The person chose a project while the launch choice was being made: apply nothing. */
  | { kind: 'superseded' }
  /** The last project's Hub cannot be used: open `projectId` (null: the start screen). */
  | {
      kind: 'fallback';
      projectId: string | null;
      pendingProjectId: string;
      marker: HubProjectMarker;
    };

/** Why each project of an unusable Hub cannot be used, as the picker shows it. */
export function hubProjectMarkers(input: {
  projects: readonly StartupProject[];
  hubs: readonly SavedHubSignIn[] | null;
  gateway: (projectId: string) => HubGatewayProjectState | null;
}): Record<string, HubProjectMarker> {
  return buildProjectHubSections({
    projects: input.projects,
    hubs: input.hubs,
    gateway: input.gateway,
    groups: EMPTY_PROJECT_GROUPS,
  }).markers;
}

function isLocal(project: StartupProject): boolean {
  return !project.remoteLink?.gateway;
}

export function chooseStartupProject(input: {
  lastProjectId: string | null;
  projects: readonly StartupProject[];
  hubs: readonly SavedHubSignIn[] | null;
  gateway: (projectId: string) => HubGatewayProjectState | null;
  /** Most recent first. */
  recentProjectIds: readonly string[];
}): StartupProjectChoice {
  const { projects, lastProjectId } = input;
  const last = projects.find((p) => p.id === lastProjectId);
  if (!last) return { kind: 'open', projectId: null };
  const marker = hubProjectMarkers(input)[last.id];
  if (!marker) return { kind: 'open', projectId: last.id };
  // A local project with no agents is still a place to go (its Agents page).
  const usable = projects.filter(isLocal);
  const byId = new Map(usable.map((p) => [p.id, p]));
  const recent = input.recentProjectIds.find((id) => byId.has(id));
  return {
    kind: 'fallback',
    projectId: recent ?? usable[0]?.id ?? null,
    pendingProjectId: last.id,
    marker,
  };
}

/**
 * A pending project can open: it still exists, its Hub is no longer marked,
 * and the gateway has reached the Hub for it since (a saved sign-in alone
 * can still read as signed in while the Hub is down).
 */
export function pendingHubProjectReady(input: {
  pendingProjectId: string;
  projects: readonly StartupProject[];
  hubs: readonly SavedHubSignIn[] | null;
  gateway: (projectId: string) => HubGatewayProjectState | null;
}): boolean {
  // Until the saved sign-ins are known an unknown Hub carries no marker.
  if (!input.hubs) return false;
  if (!input.projects.some((p) => p.id === input.pendingProjectId)) return false;
  if (input.gateway(input.pendingProjectId)?.status !== 'ok') return false;
  return !hubProjectMarkers(input)[input.pendingProjectId];
}

/**
 * The saved sign-ins with the Hub of `project` checked now. At launch nothing
 * has reached the Hub yet, so a revoked key still reads as signed in; a short
 * verify settles it. A Hub that does not answer in time counts as offline.
 */
/** The saved sign-in of the Hub a gateway project lives on. */
function projectHub(
  hubs: RemoteHubWire[],
  project: StartupProject | undefined,
): RemoteHubWire | undefined {
  const link = project?.remoteLink;
  if (!link?.gateway) return undefined;
  const want = link.hubUrl ? normalizeHubUrl(link.hubUrl) : null;
  return hubs.find(
    (h) => (link.hubId && h.id === link.hubId) || (want && normalizeHubUrl(h.url) === want),
  );
}

/**
 * The saved sign-ins with what the gateway learned about `project`'s Hub
 * this run. The gateway reports a rejected key before the saved record is
 * updated, and the picker's markers trust a saved record over the gateway, so
 * a newer `signed_out` is written into the snapshot.
 */
export function withLearnedSignOut(
  hubs: RemoteHubWire[],
  project: StartupProject | undefined,
  learned: string | undefined,
): RemoteHubWire[] {
  const saved = projectHub(hubs, project);
  if (learned !== 'signed_out' || !saved || saved.status === 'signed_out') return hubs;
  return hubs.map((h) => (h.id === saved.id ? { ...h, status: 'signed_out' } : h));
}

export async function verifyProjectHub(
  hubs: RemoteHubWire[],
  project: StartupProject | undefined,
  verify: (hubId: string) => Promise<{ hub: RemoteHubWire }>,
  timeoutMs = 5_000,
): Promise<RemoteHubWire[]> {
  const saved = projectHub(hubs, project);
  if (!saved || saved.status !== 'ok') return hubs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  let next: RemoteHubWire = saved;
  try {
    const result = await Promise.race([verify(saved.id), timedOut]);
    if (result === 'timeout') next = { ...saved, status: 'unreachable' };
    else next = result.hub;
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === 'unreachable' || code === 'timeout') next = { ...saved, status: 'unreachable' };
    else if (code === 'signed_out') next = { ...saved, status: 'signed_out' };
  } finally {
    clearTimeout(timer);
  }
  return hubs.map((h) => (h.id === saved.id ? next : h));
}

export interface StartupHubApi {
  listRemoteHubs: () => Promise<{ available?: boolean; hubs: RemoteHubWire[] }>;
  listHubGatewayProjects: () => Promise<{
    projects?: Array<{ projectId?: unknown; status?: unknown; hub?: unknown }>;
  }>;
  verifyRemoteHub: (hubId: string) => Promise<{ hub: RemoteHubWire }>;
}

/**
 * The launch choice in the desktop app. The last project is the pending Hub
 * project when one is remembered, else the project shown last, else the
 * stored agent's project. Session links skip it (`launchChoiceApplies`).
 * Seeds the gateway statuses the picker shows; any read that fails leaves
 * the usual choice.
 */
export async function loadDesktopStartupChoice(
  projects: readonly StartupProject[],
  storedAgentId: string | null,
  api: StartupHubApi,
): Promise<StartupProjectChoice> {
  const epoch = projectChoiceEpoch();
  const choice = await chooseDesktopStartupProject(projects, storedAgentId, api);
  // The person picked a project while the Hub checks ran: theirs stands.
  return projectChoiceEpoch() === epoch ? choice : { kind: 'superseded' };
}

async function chooseDesktopStartupProject(
  projects: readonly StartupProject[],
  storedAgentId: string | null,
  api: StartupHubApi,
): Promise<StartupProjectChoice> {
  // Resolved from what this app stored, not from the agent list: a Hub that
  // did not answer at startup lists its projects with no agents.
  const known = (id: string | null | undefined): id is string =>
    !!id && projects.some((p) => p.id === id);
  const pending = readPendingHubProject();
  // Read once: the window may record a provisional project while the Hub
  // checks below run.
  const recentProjectIds = readRecentProjectIds();
  const recent = recentProjectIds[0];
  // The project shown last, which a Board or Code switch records without
  // changing the active agent. The agent only stands in without recency.
  const lastProjectId = known(pending)
    ? pending
    : known(recent)
      ? recent
      : projectIdOfAgent(projects, storedAgentId);
  const last = projects.find((p) => p.id === lastProjectId);
  if (!last?.remoteLink?.gateway) return { kind: 'open', projectId: last?.id ?? null };
  try {
    const token = hubGatewaySeedToken();
    const [hubsBody, gatewayBody] = await Promise.all([
      api.listRemoteHubs(),
      api.listHubGatewayProjects(),
    ]);
    seedHubGatewayStatuses(gatewayBody.projects ?? [], token);
    const saved = hubsBody.available === false ? null : hubsBody.hubs;
    // A status the gateway already learned this run needs no new check.
    const learned = hubGatewayState(last.id)?.status;
    const hubs = !saved
      ? saved
      : learned === 'signed_out' || learned === 'ok'
        ? withLearnedSignOut(saved, last, learned)
        : await verifyProjectHub(saved, last, api.verifyRemoteHub);
    const choice = chooseStartupProject({
      lastProjectId: last.id,
      projects,
      hubs,
      gateway: (id) => hubGatewayState(id),
      recentProjectIds,
    });
    return choice.kind === 'open' && known(pending) ? { ...choice, restored: true } : choice;
  } catch {
    return { kind: 'open', projectId: last.id };
  }
}

/** What the window does with a launch choice; `undefined` fields keep the app's usual default. */
export interface LaunchSelection {
  /** Leave everything as it is, the usual default included. */
  keep?: boolean;
  /** Agent to select; null selects none (the start screen). */
  agentId?: string | null;
  view?: string;
  /** The pending Hub project to store; null clears it. */
  pending?: string | null;
}

/**
 * Turns a launch choice into the agent, view and pending project the window
 * applies. An outcome that opens a project the window was not already showing
 * (a local fallback, a restored Hub project) always navigates there, the way
 * the project switch opens a project (chat, or the Agents page of a project
 * with no agents), and to the start screen when there is no project to open. Only an ordinary launch of
 * the last project keeps the view the window restored.
 */
export function launchSelection(
  choice: StartupProjectChoice | null,
  ctx: {
    projects: readonly StartupProject[];
    /** The stored agent when it is in the project list. */
    storedAgentId: string | null;
    /**
     * The project the current view is bound to: from its route (`kanban:<id>`)
     * or, for views that keep it in their own state (Wiki, Notes...), that id.
     */
    viewProjectId: string | null;
  },
): LaunchSelection {
  if (!choice) return {};
  if (choice.kind === 'superseded') return { keep: true };
  const showing = (projectId: string) => ctx.viewProjectId === projectId;
  // As the project switch opens a project: its first active agent's chat, or
  // its Agents page when it has none. A view already on the project stays.
  const openProject = (projectId: string, agentId: string | null): LaunchSelection => {
    const project = ctx.projects.find((p) => p.id === projectId);
    const agent = agentId ?? project?.agents?.find((a) => a.active !== false)?.id ?? null;
    if (showing(projectId)) return { agentId: agent };
    return agent
      ? { agentId: agent, view: 'chat' }
      : { agentId: null, view: `project-agents:${projectId}` };
  };

  if (choice.kind === 'fallback') {
    if (!choice.projectId) {
      return { agentId: null, pending: choice.pendingProjectId, view: 'desktop-setup' };
    }
    return { ...openProject(choice.projectId, null), pending: choice.pendingProjectId };
  }
  const { projectId } = choice;
  if (!projectId) return {};
  const storedAgent =
    ctx.storedAgentId && projectIdOfAgent(ctx.projects, ctx.storedAgentId) === projectId
      ? ctx.storedAgentId
      : null;
  if (choice.restored) return { ...openProject(projectId, storedAgent), pending: null };
  // An ordinary launch keeps the restored view; without an agent the usual default applies.
  const agentId =
    storedAgent ??
    ctx.projects.find((p) => p.id === projectId)?.agents?.find((a) => a.active !== false)?.id ??
    null;
  return agentId ? { agentId, pending: null } : {};
}

function projectIdOfAgent(
  projects: readonly StartupProject[],
  agentId: string | null,
): string | null {
  if (!agentId) return null;
  return projects.find((p) => p.agents?.some((a) => a.id === agentId))?.id ?? null;
}

const RECENT_KEY = 'agentHub.recentProjects';
const PENDING_KEY = 'agentHub.pendingHubProject';
const RECENT_MAX = 50;

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** Project ids the window showed, most recent first. */
export function readRecentProjectIds(): string[] {
  try {
    const raw = JSON.parse(storage()?.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export function noteProjectShown(projectId: string): void {
  const list = readRecentProjectIds();
  if (list[0] === projectId) return;
  const next = [projectId, ...list.filter((id) => id !== projectId)].slice(0, RECENT_MAX);
  try {
    storage()?.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // Recency only picks the fallback project.
  }
}

/** The Hub project the app fell back from, reopened once its Hub can be used. */
export function readPendingHubProject(): string | null {
  return storage()?.getItem(PENDING_KEY) || null;
}

/**
 * Claims the pending Hub project right before opening it. False when it is no
 * longer pending: the person picked a project or cancelled a sign-in since
 * the reopen was decided.
 */
export function takePendingHubProject(projectId: string): boolean {
  if (readPendingHubProject() !== projectId) return false;
  writePendingHubProject(null);
  return true;
}

/**
 * Whether the launch project choice applies. A session link names what to
 * open, so it skips the choice and drops a Hub project left pending by an
 * earlier launch, which would otherwise reopen over the linked session.
 */
export function launchChoiceApplies(openedFromSessionLink: boolean): boolean {
  if (!openedFromSessionLink) return true;
  writePendingHubProject(null);
  return false;
}

// Counts the person's project choices. Work that opens a project after an
// await (the launch choice, an open after sign-in, the pending reopen) takes
// the count first and applies only if no choice was made meanwhile.
let choiceEpoch = 0;

export function projectChoiceEpoch(): number {
  return choiceEpoch;
}

/**
 * The person chose a project (or started to, by picking one that needs a
 * sign-in): forget the pending launch project and void every open still in
 * flight.
 */
export function noteProjectChoice(): void {
  choiceEpoch += 1;
  writePendingHubProject(null);
}

const pendingListeners = new Set<() => void>();

/** Called whenever the pending Hub project is set or cleared. */
export function subscribePendingHubProject(listener: () => void): () => void {
  pendingListeners.add(listener);
  return () => pendingListeners.delete(listener);
}

export function writePendingHubProject(projectId: string | null): void {
  try {
    if (projectId) storage()?.setItem(PENDING_KEY, projectId);
    else storage()?.removeItem(PENDING_KEY);
  } catch {
    // Without it the Hub project is not reopened on its own.
  }
  for (const l of pendingListeners) l();
}
