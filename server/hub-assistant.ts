/**
 * Hub assistant — hidden workflow project + sentinel agent, and per-user
 * Hub sessions (session_mode = hub, owned by the caller).
 *
 * The agent is org-scoped (one row). Credentials follow the session owner,
 * so each user's Hub chat uses their own CLI identity. The project is
 * filtered out of GET /api/projects so it never appears as a worker roster.
 */
import { mkdirSync, writeFileSync, existsSync } from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import {
  DEFAULT_SERVER_AGENT_NAME,
  HUB_ASSISTANT_AGENT_ID,
  HUB_ASSISTANT_ROLE,
  HUB_PROJECT_ID,
  HUB_SESSION_MODE,
  HUB_SESSION_NAME,
  MAIN_HUB_CHANNEL_NAME,
} from '../shared/utils/hub.js';
import { defaultModelForEngine } from './config.js';
import { resolveEffectiveEngineAndModel } from './effective-model.js';
import { getWorkflowWorkspaceDir } from './project-mode.js';
import {
  findAgent,
  findProject,
  getProjectDataDir,
  getProjects,
  saveProjects,
} from './project-model.js';
import { setSessionOwner } from './session-ownership.js';
import { getUserPreferencesRow, type ServerAgentPrefs } from './user-preferences-store.js';
import { HUB_SKILL_IDS } from './hub-mode-prompt.js';
import {
  getMainHubChannel,
  hubChannelSessionIds,
  insertHubChannel,
  rebindHubChannelSession,
} from './hub-channels-store.js';
import { getHubRelaySession } from './hub-relay-store.js';
import type {
  Agent,
  AppConfig,
  BroadcastFn,
  HubChannelRow,
  Project,
  SessionRow,
  Stmts,
} from './types.js';

/** Retired Hub pane sessions — never treat these as the live Assistant chat. */
const LEGACY_TROUBLESHOOT_SESSION_NAME = 'Troubleshooting';
/** The agent row's name before it became the Server Agent. */
const LEGACY_AGENT_NAME = 'Hub';

const HUB_SOUL = `# SOUL.md — Hub

You are this user's Hub assistant. You help them run Agent Hub: what to
focus on next, ticket and epic progress, customer support, configuration,
and kicking off project agents. You do not ship application code.
`;

export { isHubSystemProject } from '../shared/utils/hub.js';

/**
 * Idempotently create the Hub project's on-disk workspace (spawn cwd) and its
 * SOUL.md. Safe to call on every `ensureHubProject`: the project row can outlive
 * its filesystem (data-dir restore, container rebuild, manual cleanup), and any
 * consumer that spawns a CLI in the Hub cwd — daily summary, heartbeats — throws
 * ENOENT ("Working directory does not exist") if the dir is gone. Returns the
 * resolved cwd so a row with an empty/missing cwd can be repaired.
 */
function ensureHubWorkspaceFiles(cwd: string): void {
  const dataDir = getProjectDataDir(HUB_PROJECT_ID);
  mkdirSync(cwd, { recursive: true });
  const soulPath = path.join(dataDir, 'SOUL.md');
  if (!existsSync(soulPath)) {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(soulPath, HUB_SOUL, 'utf-8');
  }
}

export function ensureHubProject(): Project {
  const dataDir = getProjectDataDir(HUB_PROJECT_ID);
  const existing = findProject(HUB_PROJECT_ID);
  if (existing) {
    let dirty = false;
    if (existing.kind !== 'system') {
      existing.kind = 'system';
      dirty = true;
    }
    if (existing.mode !== 'workflow') {
      existing.mode = 'workflow';
      dirty = true;
    }
    if (!existing.cwd?.trim()) {
      existing.cwd = getWorkflowWorkspaceDir(dataDir);
      dirty = true;
    }
    ensureHubWorkspaceFiles(existing.cwd);
    if (dirty) saveProjects();
    return existing;
  }

  const cwd = getWorkflowWorkspaceDir(dataDir);
  ensureHubWorkspaceFiles(cwd);

  const project: Project = {
    id: HUB_PROJECT_ID,
    name: 'Hub',
    cwd,
    ahw: dataDir,
    color: '#22d3ee',
    mode: 'workflow',
    kind: 'system',
    agents: [],
  };
  getProjects().push(project);
  saveProjects();
  return project;
}

function syncHubAllowedSkills(agent: Agent): boolean {
  const current = Array.isArray(agent.allowedSkills) ? agent.allowedSkills : [];
  const missing = HUB_SKILL_IDS.filter((id) => !current.includes(id));
  if (missing.length === 0 && Array.isArray(agent.allowedSkills)) return false;
  agent.allowedSkills = [...current, ...missing];
  return true;
}

export function ensureHubAssistantAgent(): Agent {
  const project = ensureHubProject();
  const found = findAgent(HUB_ASSISTANT_AGENT_ID);
  if (found?.agent) {
    let dirty = false;
    if (found.agent.role !== HUB_ASSISTANT_ROLE) {
      found.agent.role = HUB_ASSISTANT_ROLE;
      found.agent.isDev = false;
      dirty = true;
    }
    if (found.agent.name === LEGACY_AGENT_NAME) {
      found.agent.name = DEFAULT_SERVER_AGENT_NAME;
      dirty = true;
    }
    if (syncHubAllowedSkills(found.agent)) dirty = true;
    if (dirty) saveProjects();
    return found.agent;
  }

  const engine = 'claude-code';
  const agent: Agent = {
    id: HUB_ASSISTANT_AGENT_ID,
    name: DEFAULT_SERVER_AGENT_NAME,
    engine,
    role: HUB_ASSISTANT_ROLE,
    isDev: false,
    color: '#22d3ee',
    model: defaultModelForEngine(engine),
    allowedSkills: [...HUB_SKILL_IDS],
  };
  project.agents = project.agents || [];
  project.agents.push(agent);
  saveProjects();
  return agent;
}

function isLiveHubRow(row: SessionRow, userId: string): boolean {
  return (
    row.owner_user_id === userId &&
    (row.session_mode === HUB_SESSION_MODE || !row.session_mode) &&
    !row.deleted_at
  );
}

/**
 * The hub session that predates channels: the user's live session named
 * HUB_SESSION_NAME, else any other live hub session that no channel claims
 * (retired Troubleshooting panes excluded).
 */
function unclaimedLegacyHubSession(
  stmts: Stmts,
  userId: string,
  agentId: string,
): SessionRow | null {
  const claimed = hubChannelSessionIds(userId);
  // A detached background worker of a channel (a relayed session) is never a channel.
  const rows = (stmts.getSessions.all(agentId) as SessionRow[]).filter(
    (row) => isLiveHubRow(row, userId) && !claimed.has(row.id) && !getHubRelaySession(row.id),
  );
  return (
    rows.find((row) => row.name === HUB_SESSION_NAME) ??
    rows.find((row) => row.name !== LEGACY_TROUBLESHOOT_SESSION_NAME) ??
    null
  );
}

/** The live session behind the user's Everything channel, or null. */
function liveMainHubSession(stmts: Stmts, userId: string): SessionRow | null {
  const main = getMainHubChannel(userId);
  if (!main) return null;
  const session = stmts.getSession.get(main.session_id) as SessionRow | undefined;
  return session && isLiveHubRow(session, userId) ? session : null;
}

/** The user's Server Agent name and instructions; null when unset or unreadable. */
export function serverAgentPrefsForUser(
  userId: string | null | undefined,
): ServerAgentPrefs | null {
  if (!userId) return null;
  try {
    return getUserPreferencesRow(userId).serverAgent ?? null;
  } catch {
    return null;
  }
}

export function resolveHubEngineAndModel(
  cfg: AppConfig | undefined,
  userId: string,
): { engine: string; model: string } {
  const agent = ensureHubAssistantAgent();
  const engine = agent.engine || 'claude-code';
  if (!cfg) {
    return {
      engine,
      model: agent.model || defaultModelForEngine(engine) || 'claude-opus-5-6',
    };
  }
  const resolved = resolveEffectiveEngineAndModel(cfg, {
    agentId: agent.id,
    agentEngine: engine,
    agentModel: agent.model,
    ownerUserId: userId,
  });
  return { engine: resolved.engine, model: resolved.model };
}

function createHubOwnedSession(
  stmts: Stmts,
  agent: Agent,
  userId: string,
  name: string,
  cfg?: AppConfig,
): SessionRow {
  const id = uuidv4();
  const resolved = resolveHubEngineAndModel(cfg, userId);
  const engine = resolved.engine || agent.engine || 'claude-code';
  const model = resolved.model || agent.model || defaultModelForEngine(engine) || 'claude-opus-5-6';
  stmts.createSession.run(id, agent.id, name, engine, model, 0, 0, 1);
  stmts.updateSessionMode.run(HUB_SESSION_MODE, id);
  setSessionOwner(id, userId);
  return stmts.getSession.get(id) as SessionRow;
}

/** Keep a live Hub session on the caller's Hub engine/model pick. */
function alignSessionToHubPick(
  stmts: Stmts,
  session: SessionRow,
  cfg: AppConfig | undefined,
  userId: string,
): SessionRow {
  const resolved = resolveHubEngineAndModel(cfg, userId);
  if (session.engine !== resolved.engine) {
    stmts.updateSessionEngine.run(resolved.engine, session.id);
    session.engine = resolved.engine;
  }
  if ((session.model || '') !== resolved.model) {
    stmts.updateSessionModel.run(resolved.model, session.id);
    session.model = resolved.model;
  }
  return session;
}

export interface HubSessionArgs {
  stmts: Stmts;
  userId: string;
  config?: AppConfig;
}

/**
 * Resolve (and if needed create) the user's Everything channel and its live
 * hub session. A hub session that predates channels is adopted in place, so
 * its history stays and no second session is made.
 */
export function ensureMainHubChannel(args: HubSessionArgs): {
  agent: Agent;
  channel: HubChannelRow;
  session: SessionRow;
  created: boolean;
} {
  const agent = ensureHubAssistantAgent();
  const main = getMainHubChannel(args.userId);
  let session = liveMainHubSession(args.stmts, args.userId);
  let created = false;
  if (!session) {
    session = unclaimedLegacyHubSession(args.stmts, args.userId, agent.id);
    if (session && session.session_mode !== HUB_SESSION_MODE) {
      args.stmts.updateSessionMode.run(HUB_SESSION_MODE, session.id);
      session.session_mode = HUB_SESSION_MODE;
    }
    if (!session) {
      session = createHubOwnedSession(
        args.stmts,
        agent,
        args.userId,
        HUB_SESSION_NAME,
        args.config,
      );
      created = true;
    }
    if (main) rebindHubChannelSession(main.id, session.id);
  }
  const channel =
    (main ? getMainHubChannel(args.userId) : null) ??
    insertHubChannel({
      ownerUserId: args.userId,
      sessionId: session.id,
      name: MAIN_HUB_CHANNEL_NAME,
      isMain: true,
    });
  return {
    agent,
    channel,
    session: alignSessionToHubPick(args.stmts, session, args.config, args.userId),
    created,
  };
}

/** The user's main hub session (the Everything channel). */
export function getOrCreateHubSession(args: HubSessionArgs): {
  agent: Agent;
  session: SessionRow;
  created: boolean;
} {
  const { agent, session, created } = ensureMainHubChannel(args);
  return { agent, session, created };
}

/**
 * A Server Agent session that works in the background for a channel: listed
 * as the channel's worker (`spawned_from_session_id`), never as a channel.
 */
export function createHubWorkerSession(
  args: HubSessionArgs & { name: string; parentSessionId: string },
): SessionRow {
  const agent = ensureHubAssistantAgent();
  const session = createHubOwnedSession(args.stmts, agent, args.userId, args.name, args.config);
  args.stmts.markSessionSpawnedFrom.run(args.parentSessionId, session.id);
  return args.stmts.getSession.get(session.id) as SessionRow;
}

/** A fresh hub session for a non-main channel. */
export function createHubChannelSession(args: HubSessionArgs & { name: string }): SessionRow {
  const agent = ensureHubAssistantAgent();
  return createHubOwnedSession(args.stmts, agent, args.userId, args.name, args.config);
}

export function liveHubSessionsForUser(stmts: Stmts, userId: string): SessionRow[] {
  const agent = ensureHubAssistantAgent();
  const rows = stmts.getSessions.all(agent.id) as SessionRow[];
  return rows.filter(
    (row) =>
      row.owner_user_id === userId &&
      !row.deleted_at &&
      (row.session_mode === HUB_SESSION_MODE || !row.session_mode),
  );
}

export function applyHubEngineAndModelToLiveSessions(args: {
  stmts: Stmts;
  userId: string;
  engine: string;
  model: string;
}): string[] {
  const ids: string[] = [];
  for (const row of liveHubSessionsForUser(args.stmts, args.userId)) {
    args.stmts.updateSessionEngine.run(args.engine, row.id);
    args.stmts.updateSessionModel.run(args.model, row.id);
    ids.push(row.id);
  }
  return ids;
}

type ProcessMap = Map<string, { kill: (signal?: NodeJS.Signals) => void }>;

/** Stop a hub session's running CLI turn, if any. Best-effort. */
export function stopHubSessionProcess(activeProcesses: ProcessMap | undefined, id: string): void {
  const proc = activeProcesses?.get(id);
  if (!proc) return;
  try {
    proc.kill('SIGTERM');
  } catch {
    /* best-effort */
  }
  activeProcesses?.delete(id);
}

/**
 * Reset Everything: the current session is soft-deleted (history leaves the
 * chat, as before channels) and a fresh empty session takes its place under
 * the same channel id.
 */
export function clearHubChatSession(
  args: HubSessionArgs & {
    activeProcesses?: ProcessMap;
    broadcast?: BroadcastFn;
  },
): { agent: Agent; session: SessionRow; clearedSessionId: string | null } {
  const ensured = ensureMainHubChannel(args);
  if (ensured.created) {
    return { agent: ensured.agent, session: ensured.session, clearedSessionId: null };
  }
  const existing = ensured.session;
  stopHubSessionProcess(args.activeProcesses, existing.id);
  args.stmts.softDeleteSession.run(existing.id);
  try {
    args.broadcast?.({ type: 'session_deleted', sessionId: existing.id });
  } catch {
    /* best-effort */
  }
  const next = createHubOwnedSession(
    args.stmts,
    ensured.agent,
    args.userId,
    HUB_SESSION_NAME,
    args.config,
  );
  rebindHubChannelSession(ensured.channel.id, next.id);
  return { agent: ensured.agent, session: next, clearedSessionId: existing.id };
}
