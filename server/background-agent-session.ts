/**
 * "Run as session" for custom background agents.
 *
 * A custom background agent normally runs its prompt as a headless one-shot
 * spawn. With `runAsSession` on, each run instead opens a real chat session
 * (visible in the sidebar, resumable by a human) under a project agent, in a
 * chosen session mode, with a set of skills preloaded into the first turn.
 *
 * `handleChat` lives in chat.ts, which heartbeat.ts must not import (cycle), so
 * the deps are late-bound from index.ts via `initBackgroundAgentSessionHook`,
 * the same pattern the wiki-doc dispatcher uses.
 */
import { v4 as uuidv4 } from 'uuid';
import type {
  Agent,
  AppConfig,
  BackgroundCustomAgentConfig,
  BroadcastFn,
  ChatMessage,
  Project,
  SessionRow,
  Stmts,
} from './types.js';
import { setSessionOwner } from './session-ownership.js';
import { broadcastSessionCreated } from './session-checkpoint-rewind.js';
import { resolveEffectiveEngineAndModel } from './effective-model.js';
import { getProjectMode, defaultSessionUseWorktreeFlag } from './project-mode.js';
import { isWorkflowProject } from './project-mode-guards.js';
import { loadSkillBody, loadSkillByName } from './skill-invoke.js';
import { resolveWorkspaceSkillsDir } from './project-paths.js';
import { resolveProjectSkillsDir } from './project-skill-paths.js';
import { agentAcceptsAutonomousTickets } from './agent-autonomy.js';

/**
 * Session control values a background session may start in. Mirrors the
 * client's session-control picker minus Design (needs a ready worktree before
 * the mode can be entered).
 */
export const BACKGROUND_SESSION_MODES = [
  'manual',
  'review',
  'push',
  'merge',
  'consult',
  'scoping',
  'skill-builder',
] as const;

export type BackgroundSessionMode = (typeof BACKGROUND_SESSION_MODES)[number];

export const DEFAULT_BACKGROUND_SESSION_MODE: BackgroundSessionMode = 'manual';

const WORKFLOW_BACKGROUND_SESSION_MODES = new Set<BackgroundSessionMode>([
  'consult',
  'scoping',
  'skill-builder',
]);

/** Roles that never host an ad-hoc background session. */
const INELIGIBLE_SESSION_ROLES = new Set([
  'reviewer',
  'docs',
  'hub-assistant',
  'skill-builder',
  'qa',
  'product',
  'outreach',
]);

export const MAX_BACKGROUND_SESSION_SKILLS = 20;

export function isBackgroundSessionMode(value: unknown): value is BackgroundSessionMode {
  return (
    typeof value === 'string' && (BACKGROUND_SESSION_MODES as readonly string[]).includes(value)
  );
}

/** Modes offered for a project: workflow projects have no build/ship levels. */
export function backgroundSessionModesForProject(
  project: Project | null | undefined,
): BackgroundSessionMode[] {
  if (isWorkflowProject(project)) {
    return BACKGROUND_SESSION_MODES.filter((m) => WORKFLOW_BACKGROUND_SESSION_MODES.has(m));
  }
  return [...BACKGROUND_SESSION_MODES];
}

/** Mode used when none is configured: workflow projects have no Build levels. */
export function defaultBackgroundSessionModeForProject(
  project: Project | null | undefined,
): BackgroundSessionMode {
  return isWorkflowProject(project) ? 'consult' : DEFAULT_BACKGROUND_SESSION_MODE;
}

/**
 * Split a control value into the two session columns it drives. Finalize
 * levels run in `chat` mode.
 */
export function resolveBackgroundSessionControl(
  value: string | null | undefined,
  project?: Project | null,
): {
  sessionMode: string;
  finalizeAutomation: 'manual' | 'review' | 'push' | 'merge';
} {
  const v = isBackgroundSessionMode(value)
    ? value
    : defaultBackgroundSessionModeForProject(project);
  switch (v) {
    case 'manual':
    case 'review':
    case 'push':
    case 'merge':
      return { sessionMode: 'chat', finalizeAutomation: v };
    default:
      return { sessionMode: v, finalizeAutomation: 'manual' };
  }
}

export function isEligibleBackgroundSessionAgent(agent: Agent | null | undefined): boolean {
  if (!agent) return false;
  return !INELIGIBLE_SESSION_ROLES.has((agent.role ?? '').trim().toLowerCase());
}

/** The configured agent when eligible, else the project's first eligible agent. */
export function pickBackgroundSessionAgent(
  project: Project,
  agentId: string | null | undefined,
): Agent | null {
  const agents = project.agents ?? [];
  if (agentId) {
    const match = agents.find((a) => a.id === agentId);
    return isEligibleBackgroundSessionAgent(match) ? (match as Agent) : null;
  }
  return agents.find((a) => isEligibleBackgroundSessionAgent(a)) ?? null;
}

/** {@link pickBackgroundSessionAgent}, with the reason when no agent can host the session. */
export function resolveBackgroundSessionAgent(
  project: Project,
  agentId: string | null | undefined,
): { agent: Agent } | { error: string } {
  const agent = pickBackgroundSessionAgent(project, agentId);
  if (agent) return { agent };
  return {
    error: agentId
      ? `Agent "${agentId}" cannot host a background session`
      : 'This project has no agent that can host a background session',
  };
}

/** Agents whose Dev mark is on. Orchestrate may start a session only on these. */
export function devMarkedAgents<T extends Pick<Agent, 'role' | 'isDev'>>(
  agents: readonly T[] | null | undefined,
): T[] {
  return (agents ?? []).filter((agent) => agentAcceptsAutonomousTickets(agent));
}

/**
 * The agent an Orchestrate forward may start. A named agent must be marked
 * Dev. With no name, the project's first Dev agent is the default.
 */
export function resolveOrchestrateForwardAgent<T extends Pick<Agent, 'id' | 'role' | 'isDev'>>(
  agents: readonly T[] | null | undefined,
  agentId: string | null | undefined,
): { agentId: string } | { error: string } {
  const devs = devMarkedAgents(agents);
  const requested = agentId?.trim() ?? '';
  if (requested) {
    const match = devs.find((agent) => agent.id === requested);
    if (!match) return { error: `Agent "${requested}" is not marked as Dev` };
    return { agentId: match.id };
  }
  const first = devs[0];
  if (!first) return { error: 'This project has no agent marked as Dev' };
  return { agentId: first.id };
}

export interface BackgroundAgentSessionDeps {
  stmts: Stmts;
  config: AppConfig;
  handleChat: (ws: unknown, msg: ChatMessage) => Promise<void>;
  broadcast: BroadcastFn;
}

let hook: BackgroundAgentSessionDeps | null = null;

export function initBackgroundAgentSessionHook(deps: BackgroundAgentSessionDeps): void {
  hook = deps;
}

export function resetBackgroundAgentSessionHook(): void {
  hook = null;
}

export class BackgroundSessionDispatchError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface BackgroundSessionDispatchResult {
  sessionId: string;
  agentId: string;
  /** The control the session started with, after the project default applied. */
  mode: BackgroundSessionMode;
  /** Skills that failed to load (missing / not allowed); the run still starts. */
  skippedSkills: string[];
}

export function backgroundSessionName(agentName: string): string {
  return `[Background] ${agentName}`;
}

/**
 * Create the session, apply mode + Finalize level + owner, stage the skill
 * injections for the first turn, and kick the prompt off. Returns once the
 * session row exists; the turn itself streams in the background, so a first
 * turn that fails to start is reported later through `onKickoffError`.
 */
export function dispatchBackgroundAgentSession(
  project: Project,
  cfg: BackgroundCustomAgentConfig,
  opts: {
    onKickoffError?: (message: string) => void;
    /** Overrides the default `[Background] <name>` session title. */
    sessionName?: string;
    /** Id for the kickoff's user message (see `ChatMessage._userMessageId`). */
    userMessageId?: string;
    /** Audit reason recorded on each preloaded skill. */
    skillReason?: string;
    /**
     * Id for the new session. Lets a caller record the id before the kickoff
     * fires (routine runs persist their tracking row first). Defaults to a uuid.
     */
    sessionId?: string;
    /**
     * Keep the session out of every session list: no sidebar row, no
     * `session_created`, no notifications. For runs whose output is posted
     * somewhere else.
     */
    hidden?: boolean;
    /**
     * Orchestrate parent that started this session. Stamped before the
     * created broadcast so clients leave it off the left session list.
     */
    spawnedFromSessionId?: string | null;
    /**
     * Run the session on this desktop machine. The prompt goes out as
     * `senderUserId` typing on that machine (they pressed Session forward there).
     */
    desktopRunner?: { machineId: string; machineName: string; senderUserId: string };
    /** A person submitted the prompt. Leave unset for a schedule or an agent. */
    sentByPerson?: boolean;
  } = {},
): BackgroundSessionDispatchResult {
  const deps = hook;
  if (!deps) {
    throw new BackgroundSessionDispatchError('no_hook', 'Session dispatch is not initialised');
  }
  const resolvedAgent = resolveBackgroundSessionAgent(project, cfg.sessionAgentId);
  if ('error' in resolvedAgent) {
    throw new BackgroundSessionDispatchError('no_session_agent', resolvedAgent.error);
  }
  const { agent } = resolvedAgent;
  const control = isBackgroundSessionMode(cfg.sessionMode)
    ? cfg.sessionMode
    : defaultBackgroundSessionModeForProject(project);
  if (!backgroundSessionModesForProject(project).includes(control)) {
    throw new BackgroundSessionDispatchError(
      'mode_not_allowed',
      `Mode "${control}" is not available on this project`,
    );
  }
  const { sessionMode, finalizeAutomation } = resolveBackgroundSessionControl(control, project);
  const ownerUserId = cfg.ownerUserId ?? null;

  const { engine, model } = resolveEffectiveEngineAndModel(deps.config, {
    agentId: agent.id,
    agentEngine: agent.engine || 'claude-code',
    agentModel: agent.model ?? null,
    ownerUserId,
    explicitEngine: cfg.engine ?? undefined,
    explicitModel: cfg.model ?? undefined,
    projectMode: getProjectMode(project),
  });

  const sessionId = opts.sessionId ?? uuidv4();
  const { stmts } = deps;
  stmts.createSession.run(
    sessionId,
    agent.id,
    opts.sessionName?.trim() || backgroundSessionName(cfg.name),
    engine,
    model,
    // A desktop-run session works in the machine's own worktree, never a Hub one.
    opts.desktopRunner ? 0 : defaultSessionUseWorktreeFlag(project),
    0,
    1,
  );
  if (opts.desktopRunner) {
    stmts.setSessionDesktopRunner.run(
      opts.desktopRunner.machineId,
      opts.desktopRunner.machineName,
      sessionId,
    );
  }
  // Before anything broadcasts about the session: the broadcast filter
  // caches whether a session is hidden on first sight.
  if (opts.hidden) stmts.markSessionHidden.run(sessionId);
  if (opts.spawnedFromSessionId) {
    stmts.markSessionSpawnedFrom.run(opts.spawnedFromSessionId, sessionId);
  }
  setSessionOwner(sessionId, ownerUserId);
  if (sessionMode !== 'chat') stmts.updateSessionMode.run(sessionMode, sessionId);
  stmts.updateSessionFinalizeAutomation.run(finalizeAutomation, sessionId);

  const skippedSkills: string[] = [];
  const injections: string[] = [];
  const skills = (cfg.skills ?? []).slice(0, MAX_BACKGROUND_SESSION_SKILLS);
  if (skills.length > 0) {
    // Skills saved through the project skills API live in the project skill
    // store (what chat turns load from); older ones may still sit under the
    // workspace `skills/` dir.
    const projectSkillsDir = resolveProjectSkillsDir(project);
    const workspaceSkillsDir = resolveWorkspaceSkillsDir(project, agent);
    for (const name of skills) {
      const skillsDir =
        projectSkillsDir && loadSkillBody(name, { skillsDir: projectSkillsDir })
          ? projectSkillsDir
          : workspaceSkillsDir;
      const injection = loadSkillByName({
        name,
        reason: opts.skillReason ?? `default skill for background agent "${cfg.name}"`,
        paths: { skillsDir },
        sessionId,
        stmts,
        broadcast: deps.broadcast,
        allowedSkills: agent.allowedSkills ?? null,
      });
      if (!injection.trim() || injection.includes('## Skill Load Error')) {
        skippedSkills.push(name);
      } else {
        injections.push(injection);
      }
    }
  }
  if (injections.length > 0) {
    stmts.updateSessionPendingSkillContext.run(injections.join('\n\n'), sessionId);
  }

  void deps
    .handleChat(null, {
      type: 'chat',
      agentId: agent.id,
      sessionId,
      content: cfg.prompt,
      ...(opts.sentByPerson ? { _sentByPerson: true } : {}),
      ...(opts.userMessageId ? { _userMessageId: opts.userMessageId } : {}),
      ...(opts.desktopRunner
        ? {
            _desktopTurnPerson: {
              userId: opts.desktopRunner.senderUserId,
              machineId: opts.desktopRunner.machineId,
            },
          }
        : {}),
    })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[Background Agent] session ${sessionId} kickoff failed: ${msg}`);
      opts.onKickoffError?.(msg);
    });

  const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
  if (session && !opts.hidden)
    broadcastSessionCreated(deps.broadcast, agent.id, session, stmts, project);
  return { sessionId, agentId: agent.id, mode: control, skippedSkills };
}
