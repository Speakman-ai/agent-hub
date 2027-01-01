import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { isHubAssistantRole } from '../shared/utils/hub.js';
import type { Agent, Project } from './types.js';

/**
 * A desktop project linked to a Hub uses the Hub project's agents, for Hub
 * sessions and Local sessions alike. Each time the gateway loads the Hub's
 * agents, the project's local roster takes a copy of them (`hubMirror`, same
 * ids), so Local sessions spawn with the Hub's definition and role lookups
 * (the Reviewer for on-demand review) find the Hub's agents.
 *
 * The sync only reads the Hub; it never writes to it. The project's own
 * agents are matched in order:
 *
 * 1. Same id as a Hub agent: the Hub's replaces it.
 * 2. A role projects are seeded with once (dev, qa, reviewer, docs,
 *    skill-builder), held by exactly one Hub agent left unmatched by (1) and
 *    by only one own agent left: folded into it (`foldedInto`). Its sessions
 *    move to the Hub agent.
 * 3. Any other own agent is dropped (`droppedOnLink`): a linked project uses
 *    the Hub's agents only. Unlinking brings it back.
 *
 * An agent taken out of use (folded, dropped, or removed on the Hub while
 * sessions here name it, `hubRemoved`) stays in `project.agents` as an
 * inactive agent (`active: false`), the state every part of the app already
 * handles: its sessions keep resolving, nothing offers it for new work.
 *
 * A snapshot is applied only while the link it was fetched for is still the
 * project's link, and never after a newer snapshot of the same Hub project.
 */

// List decorations the Hub and the gateway add to an agent; not part of it.
const LIST_ONLY_KEYS = [
  'projectId',
  'projectName',
  'cwd',
  'ahw',
  'workspace',
  'lastActivity',
  'lastMessage',
  'local',
  'hubMirror',
  'hubRemoved',
  'foldedInto',
  'droppedOnLink',
  'activeBeforeLink',
] as const;

// Runs on the Hub already; a copy must not schedule a second one here.
const HUB_ONLY_KEYS = ['heartbeat'] as const;

// The roles a project is seeded with once, so the project's own agent of one
// and the Hub's are the same agent made twice. Other roles (`sub`, custom
// ones) name kinds of agent, not one agent, and are never folded.
const FOLDABLE_ROLES = new Set([
  ...['dev', 'qa', 'reviewer', 'docs', 'skill-builder', 'product', 'outreach'],
]);

export interface LinkedRosterPlan {
  agents: Agent[];
  /** Sessions to move from a folded local agent to its Hub agent. */
  repoint: Array<{ from: string; to: string }>;
  changed: boolean;
}

export interface PlanOptions {
  /**
   * Whether an agent id belongs to another local project: agent ids are
   * global here, so that Hub agent is left out rather than shadowing it.
   */
  takenElsewhere?: (agentId: string) => boolean;
  /** Whether any session on this computer names the agent (owner or advisor). */
  hasSessions?: (agentId: string) => boolean;
}

function hubAgentOf(raw: unknown): Agent | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  if (typeof a.id !== 'string' || !a.id || a.id.startsWith('hub~')) return null;
  if (isHubAssistantRole(typeof a.role === 'string' ? a.role : null)) return null;
  const agent: Record<string, unknown> = { ...a };
  for (const key of [...LIST_ONLY_KEYS, ...HUB_ONLY_KEYS]) delete agent[key];
  return {
    ...(agent as unknown as Agent),
    name: typeof a.name === 'string' && a.name ? a.name : a.id,
    engine: typeof a.engine === 'string' && a.engine ? a.engine : 'claude-code',
    hubMirror: true,
  };
}

function roleOf(agent: Agent): string {
  return typeof agent.role === 'string' ? agent.role : '';
}

/** An agent taken out of use, inactive, with the reason. */
function outOfUse(agent: Agent, mark: Partial<Agent>): Agent {
  return {
    ...agent,
    ...mark,
    active: false,
    activeBeforeLink: agent.activeBeforeLink ?? agent.active !== false,
  };
}

function isOutOfUse(agent: Agent): boolean {
  return !!(agent.foldedInto || agent.droppedOnLink || agent.hubRemoved);
}

/** The linked project's roster for a snapshot of the Hub project's agents. */
export function planLinkedRoster(
  local: readonly Agent[],
  hubAgents: readonly unknown[],
  opts: PlanOptions = {},
): LinkedRosterPlan {
  const takenElsewhere = opts.takenElsewhere ?? (() => false);
  const hasSessions = opts.hasSessions ?? (() => false);

  const mirrors: Agent[] = [];
  const hubIds = new Set<string>();
  for (const raw of hubAgents) {
    const agent = hubAgentOf(raw);
    if (!agent || takenElsewhere(agent.id) || hubIds.has(agent.id)) continue;
    hubIds.add(agent.id);
    mirrors.push(agent);
  }
  const own = local.filter((a) => !a.hubMirror);

  // (2) Seeded roles, counted over what (1) left on both sides.
  const ownIds = new Set(own.map((a) => a.id));
  const hubLeft = mirrors.filter((m) => !ownIds.has(m.id));
  const ownLeft = own.filter((a) => !hubIds.has(a.id) && !isOutOfUse(a));
  const foldInto = new Map<string, string>();
  for (const agent of ownLeft) {
    const role = roleOf(agent);
    if (!FOLDABLE_ROLES.has(role)) continue;
    const hubOfRole = hubLeft.filter((m) => roleOf(m) === role);
    const ownOfRole = ownLeft.filter((a) => roleOf(a) === role);
    if (hubOfRole.length === 1 && ownOfRole.length === 1) foldInto.set(agent.id, hubOfRole[0].id);
  }

  const kept: Agent[] = [];
  const repoint: LinkedRosterPlan['repoint'] = [];
  for (const agent of local) {
    // (1) Same id: the Hub's copy replaces it.
    if (hubIds.has(agent.id)) continue;
    if (agent.hubMirror) {
      // Removed on the Hub: kept, inactive, for the sessions that name it.
      if (hasSessions(agent.id)) {
        const { hubMirror: _m, ...rest } = agent;
        kept.push(outOfUse(rest as Agent, { hubRemoved: true }));
      }
      continue;
    }
    if (isOutOfUse(agent)) {
      kept.push(agent);
      // Again each time: a move refused once (a transfer in progress) retries.
      if (agent.foldedInto && hubIds.has(agent.foldedInto)) {
        repoint.push({ from: agent.id, to: agent.foldedInto });
      }
      continue;
    }
    const target = foldInto.get(agent.id);
    if (target) {
      kept.push(outOfUse(agent, { foldedInto: target }));
      repoint.push({ from: agent.id, to: target });
      continue;
    }
    // (3) A linked project uses the Hub's agents only.
    kept.push(outOfUse(agent, { droppedOnLink: true }));
  }

  const agents = [...mirrors, ...kept];
  return {
    agents,
    repoint,
    changed: JSON.stringify(agents) !== JSON.stringify(local),
  };
}

/**
 * A linked project's agents once it is unlinked: the copies of Hub agents
 * become the project's own agents, dropped agents come back as they were,
 * and folded or removed ones stay inactive.
 */
export function unlinkedRoster(agents: readonly Agent[]): Agent[] {
  return agents.map((agent) => {
    const {
      hubMirror: _m,
      droppedOnLink,
      foldedInto: _f,
      hubRemoved: _r,
      activeBeforeLink,
      ...rest
    } = agent;
    const next = rest as Agent;
    if (droppedOnLink) {
      if (activeBeforeLink === false) next.active = false;
      else delete next.active;
    }
    return next;
  });
}

// Session-scoped references to an agent, as [table, session id column]. A
// fold renames the agent in each; it never adds or removes a row, so every
// participant instance keeps its id and overrides. `active_tasks` describes
// a turn already running and keeps the agent it started with.
const SESSION_AGENT_REFERENCES = [
  ['sessions', 'id'],
  ['session_agents', 'session_id'],
  ['message_queue', 'session_id'],
  ['session_dispatch_keys', 'session_id'],
] as const;

/**
 * Whether any session on this computer names the agent in one of
 * `SESSION_AGENT_REFERENCES` (owner, advisor, queued turn, dispatch key).
 * Such an agent is kept when it leaves the roster, or the session would lose
 * it.
 */
export function agentHasSessionReferences(db: Database.Database, agentId: string): boolean {
  for (const [table] of SESSION_AGENT_REFERENCES) {
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table);
    if (exists && db.prepare(`SELECT 1 FROM ${table} WHERE agent_id = ? LIMIT 1`).get(agentId)) {
      return true;
    }
  }
  return false;
}

/**
 * Moves this computer's sessions from a folded agent to its Hub agent by
 * renaming the agent id wherever a session names it (owner, advisors, queued
 * turns, dispatch keys). The pre-link archive and desktop runner rows are not
 * this computer's to edit (the link-transfer triggers refuse them), so they
 * keep the folded agent. Returns the number of sessions whose owner moved.
 */
export function repointLocalSessions(db: Database.Database, from: string, to: string): number {
  const hasTable = (table: string) =>
    !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  const exclude = (column: string) =>
    ['project_link_archived_sessions', 'project_link_runner_sessions']
      .filter(hasTable)
      .map((table) => ` AND ${column} NOT IN (SELECT session_id FROM ${table})`)
      .join('');
  return db.transaction(() => {
    let owners = 0;
    for (const [table, sessionColumn] of SESSION_AGENT_REFERENCES) {
      if (!hasTable(table)) continue;
      const changes = db
        .prepare(
          `UPDATE ${table} SET agent_id = :to WHERE agent_id = :from${exclude(sessionColumn)}`,
        )
        .run({ from, to }).changes;
      if (table === 'sessions') owners = changes;
    }
    if (hasTable('session_folders')) moveSessionFolders(db, from, to);
    return owners;
  })();
}

/**
 * Session folders belong to an agent (per user), so they follow the sessions
 * that moved. A folder none of whose sessions stayed with the folded agent
 * moves whole, empty folders included. A folder that also holds a session
 * that stayed (the pre-link archive, a runner row) stays with it, and a copy
 * under the Hub agent takes the sessions that moved.
 */
function moveSessionFolders(db: Database.Database, from: string, to: string): void {
  const folders = db.prepare('SELECT * FROM session_folders WHERE agent_id = ?').all(from) as Array<
    Record<string, unknown> & { id: string }
  >;
  const assigned = (folderId: string, owner: string) =>
    db
      .prepare(
        `SELECT a.session_id FROM session_folder_assignments a
           JOIN sessions s ON s.id = a.session_id
          WHERE a.folder_id = ? AND s.agent_id = ?`,
      )
      .all(folderId, owner) as Array<{ session_id: string }>;
  for (const folder of folders) {
    if (assigned(folder.id, from).length === 0) {
      db.prepare('UPDATE session_folders SET agent_id = ? WHERE id = ?').run(to, folder.id);
      continue;
    }
    const moved = assigned(folder.id, to);
    if (moved.length === 0) continue;
    const copyId = randomUUID();
    db.prepare(
      `INSERT INTO session_folders (id, user_id, agent_id, name, position, created_at)
       SELECT ?, user_id, ?, name, position, created_at FROM session_folders WHERE id = ?`,
    ).run(copyId, to, folder.id);
    const reassign = db.prepare(
      'UPDATE session_folder_assignments SET folder_id = ? WHERE folder_id = ? AND session_id = ?',
    );
    for (const { session_id } of moved) reassign.run(copyId, folder.id, session_id);
  }
}

export interface LinkedRosterDeps {
  takenElsewhere: (agentId: string, projectId: string) => boolean;
  hasSessions: (agentId: string) => boolean;
  /**
   * Whether the project is still linked to the Hub project the snapshot came
   * from. Checked when the snapshot is applied, so a list that answers after
   * an unlink or a relink changes nothing.
   */
  linkIsCurrent: () => boolean;
  saveProjects: () => void;
  repoint: (from: string, to: string) => void;
  log?: (message: string) => void;
}

// Per Hub project: the request time of the newest snapshot applied.
const appliedAt = new Map<string, number>();

export function resetLinkedRosterForTest(): void {
  appliedAt.clear();
}

/**
 * Brings a linked project's local roster in line with a snapshot of its Hub's
 * agents, requested at `snapshotAt`. Synchronous from the link check to the
 * save, so nothing (an unlink, another snapshot) runs in between. Returns null
 * when the snapshot is not applied.
 */
export function syncLinkedRoster(
  project: Project,
  hubProjectKey: string,
  hubAgents: readonly unknown[],
  snapshotAt: number,
  deps: LinkedRosterDeps,
): LinkedRosterPlan | null {
  if (!deps.linkIsCurrent()) return null;
  if (snapshotAt < (appliedAt.get(hubProjectKey) ?? -Infinity)) return null;
  appliedAt.set(hubProjectKey, snapshotAt);
  const plan = planLinkedRoster(project.agents ?? [], hubAgents, {
    takenElsewhere: (id) => deps.takenElsewhere(id, project.id),
    hasSessions: deps.hasSessions,
  });
  if (plan.changed) {
    project.agents = plan.agents;
    deps.saveProjects();
  }
  for (const { from, to } of plan.repoint) {
    try {
      deps.repoint(from, to);
    } catch (err) {
      deps.log?.(
        `[linked-roster] ${project.id}: moving sessions of "${from}" failed: ${String(err)}`,
      );
    }
  }
  return plan;
}
