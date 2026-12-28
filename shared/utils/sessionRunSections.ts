import {
  desktopRunOfflineReason,
  isOtherPersonsMachine,
  type DesktopRunSessionFields,
} from './desktopRunSession.js';
import { isSidebarHiddenAgent } from './sidebarAgents.js';

export interface SectionSession extends DesktopRunSessionFields {
  id: string;
}
export interface SectionRunner {
  machineId: string;
  machineName: string;
  linked: boolean;
}
/**
 * Where a session lives in a project linked to a Hub, as the desktop app
 * offers it: `hub` (on the Hub, run there or on a connected machine) or
 * `local` (only on this computer, on the project's own agent).
 */
export type SessionPlace = 'hub' | 'local';

export interface SectionCreateOptions {
  runner?: { kind: 'desktop'; machineId: string };
  /** Set in a linked desktop project, so the create path never re-picks the place. */
  place?: SessionPlace;
  /** The agent that owns the new session, when it is not the row's agent. */
  agentId?: string;
}
/** The project's own agent matching a Hub agent row, with its sessions. */
export interface SectionLocalAgent<S> {
  agentId: string;
  sessions: S[];
}
export interface SessionRunSection<S = SectionSession> {
  key: string;
  label: string;
  sessions: S[];
  createOptions: SectionCreateOptions;
  blockedReason: string | null;
  /**
   * The machine this section's Detach action removes from the project, or
   * null when it cannot be detached (not a machine, or connected with a
   * folder linked to the project).
   */
  detachMachineId: string | null;
}

/**
 * A linked desktop's Local section lists only sessions this computer owns.
 * A runner row is this computer's copy of a Hub session, already listed
 * under the Hub with its real name, so it is left out.
 */
function ownLocalSessions<S extends SectionSession>(sessions: S[]): S[] {
  return sessions.some((s) => s.hub_runner_session === true)
    ? sessions.filter((s) => s.hub_runner_session !== true)
    : sessions;
}

/** One assignment for web, desktop and mobile. Input order within each section is preserved. */
export function sessionRunSections<S extends SectionSession>({
  sessions = [],
  runners = [],
  localOnly = false,
  clientMachineId = null,
  runnerError = null,
  linkedDesktop = false,
  localAgent = null,
  hubUnavailable = null,
  detachedMachineIds = [],
}: {
  sessions?: S[];
  runners?: SectionRunner[];
  /** Machines the viewer detached from the project: no section, their sessions go under Cloud. */
  detachedMachineIds?: readonly string[];
  localOnly?: boolean;
  clientMachineId?: string | null;
  runnerError?: string | null;
  /** The desktop app's own window on a project linked to a Hub. */
  linkedDesktop?: boolean;
  /** Linked desktop only: the project's own agent this Hub agent row also offers. */
  localAgent?: SectionLocalAgent<S> | null;
  /** Linked desktop only: why the Hub cannot take a new session right now. */
  hubUnavailable?: string | null;
}): SessionRunSection<S>[] {
  if (localOnly) {
    const createOptions: SectionCreateOptions = linkedDesktop ? { place: 'local' } : {};
    return [
      {
        key: 'local',
        label: 'Local',
        sessions: linkedDesktop ? ownLocalSessions(sessions) : sessions,
        createOptions,
        blockedReason: null,
        detachMachineId: null,
      },
    ];
  }
  const cloud: SessionRunSection<S> = {
    key: 'cloud',
    label: linkedDesktop ? 'Hub' : 'Cloud',
    sessions: [],
    createOptions: linkedDesktop ? { place: 'hub' } : {},
    blockedReason: linkedDesktop ? hubUnavailable : null,
    detachMachineId: null,
  };
  // The desktop app offers two places: the Hub, where the team works, and
  // Local, where you build and then Finalize through the Hub. A Hub session
  // one of your machines runs stays under Hub rather than getting a section.
  if (linkedDesktop) {
    cloud.sessions.push(...sessions);
    const sections = [cloud];
    if (localAgent) {
      sections.push({
        key: 'local',
        label: 'Local',
        sessions: ownLocalSessions(localAgent.sessions),
        createOptions: { place: 'local', agentId: localAgent.agentId },
        blockedReason: null,
        detachMachineId: null,
      });
    }
    return sections;
  }
  const detached = new Set(detachedMachineIds);
  const machines = new Map<string, SessionRunSection<S>>();
  const machine = (id: string, name?: string | null) => {
    const existing = machines.get(id);
    if (existing) return existing;
    const runner = runners.find((r) => r.machineId === id);
    const label = runner?.machineName || name || (id === clientMachineId ? 'this machine' : id);
    const section: SessionRunSection<S> = {
      key: `machine:${id}`,
      label: id !== clientMachineId ? label : 'This computer',
      sessions: [],
      createOptions: { runner: { kind: 'desktop', machineId: id } },
      blockedReason:
        runnerError ||
        (!runner
          ? `Offline: ${label} is not connected`
          : !runner.linked
            ? `${label} has no folder linked to this project. Link one in the desktop app first.`
            : null),
      detachMachineId: runner?.linked ? null : id,
    };
    machines.set(id, section);
    return section;
  };
  if (clientMachineId && !detached.has(clientMachineId)) machine(clientMachineId);
  for (const runner of runners) {
    if (!detached.has(runner.machineId)) machine(runner.machineId, runner.machineName);
  }
  // Machine sections are the viewer's own machines only. The Hub withholds
  // another person's machine (no id, `*_other_person` set), so whatever runs
  // there is listed under Cloud and never adds a section.
  for (const session of sessions) {
    const mine =
      session.runner_kind === 'desktop' &&
      !!session.runner_machine_id &&
      !detached.has(session.runner_machine_id) &&
      !isOtherPersonsMachine(session);
    const section = mine ? machine(session.runner_machine_id!, session.runner_machine_name) : cloud;
    section.sessions.push(session);
    if (mine && !runnerError && !runners.some((r) => r.machineId === session.runner_machine_id)) {
      section.blockedReason = desktopRunOfflineReason(session) || section.blockedReason;
    }
  }
  return [cloud, ...machines.values()];
}

/**
 * The rows a section draws, in its own order. A Hub session this computer
 * runs has the same id in the Hub agent's list and in the local agent's list
 * (the runner's 'Cloud session' copy), so each section reads one list: Local
 * the local rows, every other section the Hub rows. Duplicate ids keep the
 * first row.
 */
export function sectionRowsFor<R extends { id: string }>({
  section,
  hubRows,
  localRows,
}: {
  section: Pick<SessionRunSection<{ id: string }>, 'key' | 'sessions'>;
  hubRows: R[];
  localRows: R[];
}): R[] {
  const ids = new Set(section.sessions.map((s) => s.id));
  const seen = new Set<string>();
  const out: R[] = [];
  for (const row of section.key === 'local' ? localRows : hubRows) {
    if (!ids.has(row.id) || seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  return out;
}

const HUB_AGENT_ID_RE = /^hub~[0-9a-f]{12}~(.+)$/;

/**
 * The project's own agent id behind a Hub agent id as the desktop gateway
 * names it (`hub~<hub key>~<agent>`), or null for any other id.
 */
export function hubAgentBaseId(agentId: string | null | undefined): string | null {
  const m = agentId ? HUB_AGENT_ID_RE.exec(agentId) : null;
  return m ? m[1] : null;
}

type LinkedAgent = {
  id: string;
  local?: boolean | null;
  role?: string | null;
  active?: boolean | null;
};

/** Agents that get a sidebar row: active and not a helper with its own page. */
function pairable(agent: LinkedAgent): boolean {
  return agent.active !== false && !isSidebarHiddenAgent(agent);
}

/**
 * Which local agent each Hub agent of a linked project holds, by Hub agent id.
 * The local agent of the same id first. Failing that, the project's one
 * unmatched local dev agent goes with its one unmatched Hub dev agent: a
 * project added before local agents took the Hub dev agent's id has its local
 * agent named `<project>-dev`, and renaming it would orphan its sessions.
 * Only agents the sidebar shows take part, so a caller holding the whole agent
 * list gets the same pairs as the sidebar.
 */
export function linkedAgentPairs(all: readonly LinkedAgent[]): Map<string, string> {
  const agents = all.filter(pairable);
  const pairs = new Map<string, string>();
  const localIds = new Set(agents.filter((a) => a.local).map((a) => a.id));
  const used = new Set<string>();
  for (const agent of agents) {
    if (agent.local) continue;
    const base = hubAgentBaseId(agent.id);
    if (base && localIds.has(base) && !used.has(base)) {
      pairs.set(agent.id, base);
      used.add(base);
    }
  }
  const hubDevs = agents.filter(
    (a) => !a.local && a.role === 'dev' && hubAgentBaseId(a.id) && !pairs.has(a.id),
  );
  const localDevs = agents.filter((a) => a.local && a.role === 'dev' && !used.has(a.id));
  if (hubDevs.length === 1 && localDevs.length === 1) {
    pairs.set(hubDevs[0].id, localDevs[0].id);
  }
  return pairs;
}

/**
 * A linked project's agent rows: each Hub agent with the local agent it holds
 * (see `linkedAgentPairs`, shown in its Local section), then local agents with
 * no Hub counterpart on their own rows. A matched local agent gets no row of
 * its own.
 */
export function pairLinkedAgents<A extends LinkedAgent>(
  agents: readonly A[],
): Array<{ agent: A; localAgent: A | null }> {
  const pairs = linkedAgentPairs(agents);
  const locals = new Map(agents.filter((a) => a.local).map((a) => [a.id, a]));
  const paired = new Set(pairs.values());
  const rows: Array<{ agent: A; localAgent: A | null }> = [];
  for (const agent of agents) {
    if (agent.local) continue;
    const localId = pairs.get(agent.id);
    rows.push({ agent, localAgent: (localId && locals.get(localId)) || null });
  }
  for (const agent of locals.values()) {
    if (!paired.has(agent.id)) rows.push({ agent, localAgent: null });
  }
  return rows;
}

/** Hub reachability of a linked project, as the desktop app's gateway reports it. */
export type LinkedHubStatus = 'unknown' | 'ok' | 'offline' | 'signed_out';

/**
 * Where a new session goes when nobody picked: on the Hub while it answers
 * (or before its state is known), on this computer while it is offline or
 * signed out.
 */
export function defaultSessionPlace(status: LinkedHubStatus | null | undefined): SessionPlace {
  return status === 'offline' || status === 'signed_out' ? 'local' : 'hub';
}

/** Why a Hub session cannot be started now, in the gateway's own words; null when it can. */
export function hubUnavailableReason(
  status: LinkedHubStatus | null | undefined,
  hub: string | null | undefined,
): string | null {
  const host = hub || 'The Hub';
  if (status === 'offline')
    return `${host} is unreachable. This project is offline until it answers.`;
  if (status === 'signed_out')
    return `Signed out of ${hub || 'the Hub'}. Sign in again to use this project.`;
  return null;
}
