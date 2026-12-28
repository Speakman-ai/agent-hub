/**
 * Whether a Session forward card can start its session.
 *
 * `dispatchProjectSession` runs these checks when a card is pressed, and the
 * chat handler runs them when an agent posts one (`postedForwardRefusal`), so
 * a card the press would refuse is shown disabled and the agent hears why
 * while it can still post a corrected one. Nothing here starts, claims or
 * writes anything.
 *
 * An epic card is also checked for readiness (epic running, blockers, holds):
 * the manager is offered the card again once it is ready. Left to the press
 * are a lack of room, where the server queues the card and Auto start retries
 * it, and what the person picks or fixes there: the machine to run on and a
 * missing local folder.
 */
import type { Agent, Project, SessionRow, Stmts } from './types.js';
import {
  resolveBackgroundSessionAgent,
  resolveOrchestrateForwardAgent,
} from './background-agent-session.js';
import {
  epicCardUnready,
  epicForwardCard,
  type EpicForwardResolution,
  type EpicForwardStmts,
} from './epic-worker-dispatch.js';
import { gatewayLinkFor, knownHubAgents, localAgentId } from './hub-gateway.js';
import { getLinkTransfer } from './project-link-transfer.js';
import { canViewProject } from './project-visibility.js';
import { serverAgentCaller } from './server-agent-skills.js';
import {
  epicModeDispatchError,
  orchestrateParentLinkError,
  orchestrateSpawnParentId,
} from './session-mode.js';
import {
  resolveForwardTarget,
  type ExtractedForward,
} from '../shared/utils/extractForwardBlocks.js';
import { isInternalSystemProject } from '../shared/utils/hub.js';
import { hubAgentBaseId } from '../shared/utils/sessionRunSections.js';
import { linkedForwardAgents } from '../shared/utils/sessionForwardTarget.js';

export interface ForwardRefusal {
  status: number;
  error: string;
  code: string;
}

export type ForwardCallerCheck =
  | { ok: true; sessionAgentId: string | null; spawnedFromSessionId: string | null }
  | { ok: false; refusal: ForwardRefusal };

const refuse = (status: number, error: string, code: string): ForwardRefusal => ({
  status,
  error,
  code,
});

/** The chat the card is in: may it start a session, and with this agent? */
export function checkForwardCaller(args: {
  project: Pick<Project, 'agents'> | null;
  callingSession: SessionRow | undefined;
  ownerUserId: string | null;
  agentId: string | null;
}): ForwardCallerCheck {
  const { project, callingSession, ownerUserId, agentId } = args;
  const epicError = epicModeDispatchError(callingSession);
  if (epicError) return { ok: false, refusal: epicError };
  const spawnedFromSessionId = orchestrateSpawnParentId(callingSession);
  if (!spawnedFromSessionId || !callingSession) {
    return { ok: true, sessionAgentId: agentId, spawnedFromSessionId: null };
  }
  const parentError = orchestrateParentLinkError(callingSession, ownerUserId);
  if (parentError) return { ok: false, refusal: parentError };
  if (!project) return { ok: true, sessionAgentId: agentId, spawnedFromSessionId };
  const resolved = resolveOrchestrateForwardAgent(project.agents, agentId);
  if ('error' in resolved) {
    return { ok: false, refusal: refuse(400, resolved.error, 'no_session_agent') };
  }
  return { ok: true, sessionAgentId: resolved.agentId, spawnedFromSessionId };
}

/** What the card starts: an epic card's worker, or a session on a project agent. */
export function forwardTargetRefusal(
  stmts: Pick<Stmts, 'getKanbanBoard'>,
  args: {
    project: Project | null;
    epicTarget: EpicForwardResolution;
    sessionAgentId: string | null;
  },
): ForwardRefusal | null {
  const { project, epicTarget, sessionAgentId } = args;
  if (epicTarget.kind === 'invalid') return refuse(409, epicTarget.error, 'epic_forward_invalid');
  if (!project) return null;
  if (epicTarget.kind === 'none') {
    const agent = resolveBackgroundSessionAgent(project, sessionAgentId);
    return 'error' in agent ? refuse(400, agent.error, 'no_session_agent') : null;
  }
  // Starting an epic card's worker claims and links the card, and the board of
  // a project that moved to its Hub is a read-only archive here.
  if (getLinkTransfer(project.id)?.phase === 'archived') {
    return refuse(
      409,
      "This project moved to its Hub, so its board is read-only on this computer. Start this epic card's worker from the Hub.",
      'project_transfer_locked',
    );
  }
  const board = stmts.getKanbanBoard.get(project.id) as { id: string } | undefined;
  if (epicTarget.epic.board_id !== board?.id) {
    return refuse(
      404,
      `Epic "${epicTarget.epic.name}" is not on the board of ${project.name || project.id}`,
      'epic_card_not_found',
    );
  }
  return null;
}

/** Whether a session's owner may start a session in this project. */
export function ownerCanUseProject(project: Project, ownerUserId: string): boolean {
  return (
    !isInternalSystemProject(project) && canViewProject(project, serverAgentCaller(ownerUserId))
  );
}

export interface PostedForwardDeps {
  stmts: EpicForwardStmts & Pick<Stmts, 'getKanbanBoard'>;
  getProjects: () => readonly Project[];
  canUseProject?: (project: Project, ownerUserId: string) => boolean;
  /**
   * Set when the chat is a Hub session this computer runs, so its cards start
   * on the Hub, with the mode the Hub sent for it. The Hub is the one to ask
   * (`askHubForwardRefusal`); this check is what is left when it cannot answer.
   */
  runsForHub?: { sessionMode: string | null };
}

/** An agent row as the project and agent lists show it to the client. */
type AgentRow = Agent & { projectId: string; local?: boolean };

function agentRowsOf(project: Project): AgentRow[] {
  const link = gatewayLinkFor(project);
  const own = (project.agents ?? []).map((a) => ({ ...a, projectId: project.id }));
  if (!link) return own;
  return [
    ...(knownHubAgents(project) ?? []).map((a) => ({
      ...a,
      id: localAgentId(link.hubUrl, a.id),
      projectId: project.id,
    })),
    ...own.map((a) => ({ ...a, local: true })),
  ];
}

/** One server a card can start on: its roster, and the chat as that server knows it. */
interface ForwardPlace {
  project: Project;
  agentId: string;
  callingSession: SessionRow | undefined;
}

/** The checks a press runs on that server for a card that names no epic card. */
function placeRefusal(
  stmts: PostedForwardDeps['stmts'],
  place: ForwardPlace,
  ownerUserId: string | null,
): ForwardRefusal | null {
  const caller = checkForwardCaller({ ...place, ownerUserId });
  if (!caller.ok) return caller.refusal;
  return forwardTargetRefusal(stmts, {
    project: place.project,
    epicTarget: { kind: 'none' },
    sessionAgentId: caller.sessionAgentId,
  });
}

/**
 * Why a card in a desktop project linked to a Hub could start in neither place
 * it can be pressed for, or null when one of them takes it. The places are the
 * ones the card offers (`linkedForwardStart`), and each is judged by the checks
 * its own server runs. The Hub's roster is the one it last listed; before it
 * has listed any, a card for one of its agents is left to the press.
 */
function linkedPlaceRefusal(
  deps: PostedForwardDeps,
  args: {
    project: Project;
    agentId: string;
    callingSession: SessionRow;
    ownerUserId: string | null;
  },
): ForwardRefusal | null {
  const { project, agentId, callingSession, ownerUserId } = args;
  const ids = linkedForwardAgents(agentId, agentRowsOf(project));
  const places: ForwardPlace[] = [];
  if (ids.localAgentId && !deps.runsForHub) {
    places.push({ project, agentId: ids.localAgentId, callingSession });
  }
  const hubRoster = knownHubAgents(project);
  const onHub = hubAgentBaseId(ids.hubAgentId);
  if (hubRoster && onHub) {
    places.push({
      project: { ...project, agents: hubRoster },
      agentId: onHub,
      // A Local chat does not exist on the Hub, so no parent rule applies
      // there. Of a Hub session's rules only Orchestrate's can be told from
      // the mode; the others need rows this computer does not have.
      callingSession:
        deps.runsForHub?.sessionMode === 'orchestrate'
          ? { ...callingSession, session_mode: 'orchestrate' }
          : undefined,
    });
  }
  const refusals = places.map((place) => placeRefusal(deps.stmts, place, ownerUserId));
  if (refusals.includes(null)) return null;
  if (refusals.length > 0) return refusals[0];
  if (!hubRoster) return null;
  return refuse(
    400,
    `Agent "${hubAgentBaseId(agentId) ?? agentId}" is not on ${project.name || project.id}`,
    'no_session_agent',
  );
}

/** Why pressing this card would be refused, or null when it would start. */
export function postedForwardRefusal(
  deps: PostedForwardDeps,
  args: {
    forward: Pick<ExtractedForward, 'projectId' | 'agentId' | 'cardId'>;
    callingSession: SessionRow;
    /** The project of the chat the card is in. */
    chatProject: Project;
  },
): ForwardRefusal | null {
  const { forward, callingSession, chatProject } = args;
  const ownerUserId = callingSession.owner_user_id?.trim() || null;
  const listed = deps.getProjects();
  const projects = listed.some((p) => p.id === chatProject.id) ? listed : [...listed, chatProject];
  // The same mapping the card uses for the press.
  const target = resolveForwardTarget(forward, {
    chatProjectId: chatProject.id,
    projects,
    agents: projects.flatMap(agentRowsOf),
  });
  if (!target.projectId) {
    return refuse(404, `No agent "${forward.agentId}" on any project`, 'no_session_agent');
  }
  const project = projects.find((p) => p.id === target.projectId) ?? null;
  const canUse = deps.canUseProject ?? ownerCanUseProject;
  if (!project || (ownerUserId && !canUse(project, ownerUserId))) {
    return refuse(404, `Project "${target.projectId}" not found`, 'project_not_found');
  }
  const epicTarget = epicForwardCard(deps.stmts, callingSession, forward.cardId);
  if (epicTarget.kind === 'none' && gatewayLinkFor(project)) {
    return linkedPlaceRefusal(deps, {
      project,
      agentId: target.agentId,
      callingSession,
      ownerUserId,
    });
  }
  const caller = checkForwardCaller({
    project,
    callingSession,
    ownerUserId,
    agentId: forward.agentId,
  });
  if (!caller.ok) return caller.refusal;
  const refusal = forwardTargetRefusal(deps.stmts, {
    project,
    epicTarget,
    sessionAgentId: caller.sessionAgentId,
  });
  if (refusal || epicTarget.kind !== 'card') return refusal;
  // On a press the worker start runs this same readiness check itself.
  const unready = epicCardUnready({ project, epic: epicTarget.epic, card: epicTarget.card });
  if (!unready) return null;
  return refuse(
    unready.code === 'not_found' ? 404 : 409,
    unready.error,
    `epic_card_${unready.code}`,
  );
}

/**
 * Times one user turn may be continued so the agent can correct a refused
 * card. Past it the card stays disabled and the turn ends.
 */
export const MAX_FORWARD_CORRECTIONS = 2;

/** The observation that tells the agent which of its cards were refused. */
export function buildForwardRefusalObservation(
  refused: ReadonlyArray<{ name: string; reason: string }>,
): string {
  const lines = [...new Set(refused.map((r) => `- "${r.name}": ${r.reason}`))];
  return [
    '## Session forward card refused',
    'Agent Hub checked the agenthub:forward cards you just posted. These cannot start, so the person sees them disabled with the reason:',
    ...lines,
    'Fix the cause and post a corrected card now, or tell the person why the session cannot start. Any other card you posted is still open; do not post it again.',
  ].join('\n');
}
