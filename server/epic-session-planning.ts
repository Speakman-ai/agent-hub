/**
 * Planning toggle for an Epic mode session. Planning on: the session scopes
 * the epic. Planning off: the same session becomes the epic's manager and the
 * first phase starts. No second chat is opened.
 *
 * The board route and the chat path (an answer to the "Start the epic?"
 * picker, sent from any client) both go through here, so web, mobile and
 * Electron get the same transition.
 */
import { answerStartsEpic, canRunEpicFromSession } from '../shared/utils/epicPlanning.js';
import { DESKTOP_RUN_EPIC_START_OWNER_REFUSAL } from '../shared/utils/desktopRunModes.js';
import {
  desktopRunnerSupportsTurnAccess,
  desktopRunnerTarget,
} from './desktop-runner/session-runner.js';
import { desktopRunManagerRefusal } from './desktop-runner/turn-access.js';
import { getSessionOwner } from './session-ownership.js';
import { automaticWorkOwner } from './project-autonomy.js';
import { getDb } from './db.js';
import { getEpicManager } from './epic-manager.js';
import { clearEpicPlanApproval } from './epic-plan-approval.js';
import { pauseEpicDispatch } from './epic-session-close.js';
import { enrichSessionForClient, type SessionWireRow } from './session-checkpoint-rewind.js';
import { holdSpendOutsideEpic } from './spend-ledger.js';
import { getOrCreateBoard } from './routes/board.js';
import {
  scheduleAutonomousEpic,
  scheduleAutonomousPhase,
  startAutonomousPhase,
} from './autonomous.js';
import type { KanbanEpicRow, KanbanPhaseRow, Project, SessionRow, Stmts } from './types.js';

export interface EpicSessionPlanningDeps {
  stmts: Stmts;
  broadcast: (data: Record<string, unknown>) => void;
  findProject: (projectId: string) => Project | null | undefined;
  /** Project id of the agent that owns the session, or null when unknown. */
  agentProjectId: (agentId: string) => string | null;
}

export interface EpicSessionPlanningInput {
  projectId: string;
  epicId: string;
  sessionId: string;
  planning: boolean;
  ownerUserId: string;
  /** A person asked for this, not an agent acting as `ownerUserId`. */
  startedByPerson?: boolean;
}

export type EpicSessionPlanningResult =
  | {
      ok: true;
      session: SessionWireRow;
      planning: boolean;
      phaseId?: string;
    }
  | { ok: false; status: 400 | 404 | 409; error: string; code?: string };

function fail(
  status: 400 | 404 | 409,
  error: string,
  code?: string,
): Extract<EpicSessionPlanningResult, { ok: false }> {
  return { ok: false, status, error, ...(code ? { code } : {}) };
}

/** Planning is on unless the session is explicitly running the epic. */
export function sessionEpicPlanningOn(
  session: { epic_planning?: number | null } | null | undefined,
): boolean {
  return session?.epic_planning !== 0;
}

/**
 * Validates everything before writing anything, so a refused request leaves
 * the session, the epic and its phases as they were.
 */
export async function setEpicSessionPlanning(
  deps: EpicSessionPlanningDeps,
  input: EpicSessionPlanningInput,
): Promise<EpicSessionPlanningResult> {
  const { stmts, broadcast } = deps;
  const { projectId, epicId, sessionId, planning, ownerUserId } = input;

  const project = deps.findProject(projectId);
  if (!project) return fail(404, 'Project not found');
  const { board } = getOrCreateBoard(stmts, projectId);
  const epic = stmts.getKanbanEpic.get(epicId) as KanbanEpicRow | undefined;
  if (!epic || epic.board_id !== board.id) return fail(404, 'Epic not found');
  const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
  if (!session || session.deleted_at) return fail(404, 'Session not found');
  if (deps.agentProjectId(session.agent_id) !== projectId) {
    return fail(400, 'Session is not on this project');
  }
  if (session.linked_spec_item_id || session.spike_card_id) {
    return fail(400, 'A spike session cannot start the epic');
  }
  if (session.linked_epic_id && session.linked_epic_id !== epic.id) {
    return fail(400, 'Session is linked to a different epic');
  }
  if (!canRunEpicFromSession(session)) {
    return fail(400, 'Turn on Epic mode in this session first', 'not_epic_mode');
  }
  // Planning off makes this chat the epic's manager. On a session that runs
  // on a machine its wake-ups are automation acting for whoever started the
  // epic, which the machine only runs for its owner, and as planning turns,
  // which an app without `turn-access` cannot restrict.
  const desktopTarget = planning ? null : desktopRunnerTarget(session);
  if (desktopTarget) {
    const sessionOwner = getSessionOwner(session.id);
    if (!sessionOwner || sessionOwner !== ownerUserId) {
      return fail(400, DESKTOP_RUN_EPIC_START_OWNER_REFUSAL, 'desktop_run_session');
    }
    // The manager would become the project owner's, who cannot use this machine.
    if ((automaticWorkOwner(project) ?? sessionOwner) !== sessionOwner) {
      return fail(
        400,
        'Automatic work on this project runs as the person who set it up, so the epic cannot run from a session on your machine. Start it from a cloud session.',
        'desktop_run_session',
      );
    }
    const outdated = desktopRunManagerRefusal(
      desktopRunnerSupportsTurnAccess(sessionOwner, desktopTarget),
    );
    if (outdated) return fail(400, outdated, 'desktop_run_session');
  }

  // Another live chat already manages this epic. Handing it over silently
  // would leave two chats thinking they run the epic.
  const manager = getEpicManager();
  if (
    epic.manager_session_id &&
    epic.manager_session_id !== session.id &&
    manager?.hasLiveManager(epic.id)
  ) {
    return fail(409, 'Another session is already managing this epic', 'epic_manager_exists');
  }

  if (planning) {
    stmts.updateSessionLinkedEpic.run(epic.id, session.id);
    // Pause while the session is still the manager, then return it to Epic
    // mode so planning can continue in this chat.
    pauseEpicDispatch(
      {
        stmts,
        db: getDb(),
        broadcast,
        rescheduleEpic: scheduleAutonomousEpic,
        reschedulePhase: scheduleAutonomousPhase,
        pauseManager: (id) => getEpicManager()?.pause(id),
      },
      epic.id,
    );
    clearEpicPlanApproval(project, epic.id);
    stmts.updateSessionMode.run('scoping', session.id);
    stmts.setSessionEpicPlanning.run(1, session.id);
    const updated = stmts.getSession.get(session.id) as SessionRow;
    const enriched = enrichSessionForClient(updated, stmts);
    broadcast({ type: 'session-updated', session: enriched });
    return { ok: true, session: enriched, planning: true };
  }

  const phases = stmts.getKanbanPhasesByEpic.all(epic.id) as KanbanPhaseRow[];
  const phase = phases[0];
  if (!phase) return fail(400, 'Add a phase before starting the epic');

  // Everything this start may write, so a refused start leaves the session,
  // the phase and the epic exactly as they were.
  const releaseSpend = holdSpendOutsideEpic(getDb(), session.id);
  const restore = () => {
    stmts.updateSessionLinkedEpic.run(session.linked_epic_id ?? null, session.id);
    stmts.updateSessionMode.run(session.session_mode, session.id);
    stmts.setSessionEpicPlanning.run(session.epic_planning ?? null, session.id);
    stmts.setEpicManagerSession.run(epic.manager_session_id ?? null, epic.id);
    stmts.setPhaseAutonomousEnabledBy.run(phase.autonomous_enabled_by ?? null, phase.id);
    stmts.updateKanbanPhase.run(
      phase.name,
      phase.description,
      phase.autonomous,
      phase.autonomous_interval,
      phase.autonomous_max_concurrent,
      phase.autonomous_model ?? null,
      phase.autonomous_send_it ?? 0,
      phase.id,
    );
    stmts.setPhaseAutonomousRunning.run(phase.autonomous_running ?? 0, phase.id);
    releaseSpend();
  };

  stmts.updateSessionLinkedEpic.run(epic.id, session.id);
  if (!phase.autonomous) {
    stmts.setPhaseAutonomousEnabledBy.run(ownerUserId, phase.id);
    stmts.updateKanbanPhase.run(
      phase.name,
      phase.description,
      1,
      phase.autonomous_interval,
      phase.autonomous_max_concurrent,
      phase.autonomous_model ?? null,
      phase.autonomous_send_it ?? 0,
      phase.id,
    );
  }
  try {
    await startAutonomousPhase(projectId, phase.id, ownerUserId, {
      managerSessionId: session.id,
      startedByPerson: input.startedByPerson,
    });
  } catch (err: unknown) {
    restore();
    return fail(400, err instanceof Error ? err.message : String(err));
  }
  const updated = stmts.getSession.get(session.id) as SessionRow;
  broadcast({ type: 'kanban_update', projectId });
  // Report what happened to this chat, never a different manager's success.
  const after = stmts.getKanbanEpic.get(epic.id) as KanbanEpicRow | undefined;
  if (updated.epic_planning !== 0 || after?.manager_session_id !== session.id) {
    return fail(409, 'The epic did not start in this session', 'epic_not_adopted');
  }
  const enriched = enrichSessionForClient(updated, stmts);
  // Every open client flips its Planning toggle, whichever surface started it.
  broadcast({ type: 'session-updated', session: enriched });
  return {
    ok: true,
    session: enriched,
    planning: sessionEpicPlanningOn(updated),
    phaseId: phase.id,
  };
}

/**
 * A chat message answered the Epic mode picker with "Start the epic". Runs the
 * planning-off transition for that session. Returns null when the message is
 * not a start answer for a planning session, otherwise the outcome, so the
 * turn can tell the person when the epic did not start.
 */
export async function startEpicFromAnswer(
  deps: EpicSessionPlanningDeps,
  input: {
    session: SessionRow;
    projectId: string;
    content: string | null | undefined;
    ownerUserId: string | null;
    /** The message is a person's, not a turn the Hub sent. */
    startedByPerson?: boolean;
  },
): Promise<{ started: true } | { started: false; error: string } | null> {
  const { session, projectId, content, ownerUserId } = input;
  const epicId = session.linked_epic_id;
  if (!epicId || !canRunEpicFromSession(session) || session.session_mode !== 'scoping') {
    return null;
  }
  if (!sessionEpicPlanningOn(session)) return null;
  if (!answerStartsEpic(content)) return null;
  if (!ownerUserId)
    return { started: false, error: 'The session has no owner to start the epic as.' };
  const result = await setEpicSessionPlanning(deps, {
    projectId,
    epicId,
    sessionId: session.id,
    planning: false,
    ownerUserId,
    startedByPerson: input.startedByPerson,
  });
  if (!result.ok) return { started: false, error: result.error };
  return { started: true };
}
