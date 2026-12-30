import {
  desktopCallerUserId,
  isAgentCredentialRequest,
  type AuthenticatedRequest,
} from '../auth.js';
/**
 * POST /api/projects/:projectId/sessions/dispatch — start a chat session on a
 * project agent and send it a first prompt, without opening it in a client.
 *
 * Used by the Session forward card button in web and mobile. The session belongs to the acting user: the
 * JWT / per-user key identity, or, for an agent on the global key, the owner
 * of the calling session. The response carries a ready-made chat ref token so
 * the caller can link the new session in its reply.
 */
import { localSessionFolderRefusal } from '../local-session-folder.js';
import { createHash, randomUUID } from 'crypto';
import { Router, type Request, type Response } from 'express';
import { z, registerPath, registerComponent } from '../openapi/registry.js';
import type { KanbanCardRow, KanbanEpicRow, Project, RouteDeps, SessionRow } from '../types.js';
import { orchestrateRailParentId } from '../../shared/utils/orchestrateRail.js';
import { canViewProject } from '../project-visibility.js';
import { resolveVisibilityCaller } from '../project-visibility-middleware.js';
import { resolveGoogleConnectionUserId } from '../google-connection-user.js';
import {
  BACKGROUND_SESSION_MODES,
  type BackgroundSessionMode,
  BackgroundSessionDispatchError,
  defaultBackgroundSessionModeForProject,
  dispatchBackgroundAgentSession,
  isBackgroundSessionMode,
  pickBackgroundSessionAgent,
  resolveBackgroundSessionControl,
} from '../background-agent-session.js';
import { checkDesktopRunForward } from '../desktop-runner/forward-target.js';
import { epicRunTarget, runTargetMachineLabel } from '../desktop-runner/epic-run-target.js';
import { isWorkflowProject } from '../project-mode-guards.js';
import { isInternalSystemProject } from '../../shared/utils/hub.js';
import { formatHubChatRefToken } from '../../shared/utils/hubChatRefTokens.js';
import { parseSessionForwardDispatchKey } from '../../shared/utils/sessionForwardDispatchKey.js';
import { SESSION_FORWARD_STARTED_EVENT } from '../../shared/utils/orchestrateLaunchClient.js';
import { HUB_FORWARD_HASH } from '../local-forward-hold.js';
import { publishSessionNeedsInput } from '../session-needs-input.js';
import { hubRelaySessionEvent, recordHubRelayFromCallingSession } from '../hub-relay-store.js';
import { getLinkTransfer } from '../project-link-transfer.js';
import { checkForwardCaller, forwardTargetRefusal } from '../session-forward-check.js';
import { isPersonStart } from '../epic-plan-approval.js';
import { promptSender } from '../message-person.js';
import { automaticWorkOwner } from '../project-autonomy.js';
import { getEpicWorkerStarter, resolveEpicForwardTarget } from '../epic-worker-dispatch.js';
import {
  FINALIZE_AUTOMATION_LEVELS,
  type FinalizeAutomationLevel,
} from '../finalize/automation.js';

const MAX_PROMPT_CHARS = 50_000;
const MAX_NAME_CHARS = 120;
const MAX_IDEMPOTENCY_KEY_CHARS = 512;

export const DispatchSessionRequestSchema = z
  .object({
    prompt: z.string().trim().min(1).max(MAX_PROMPT_CHARS).openapi({
      description: 'First message sent to the new session.',
    }),
    agentId: z.string().min(1).optional().openapi({
      description:
        "Project agent that hosts the session. Defaults to the project's first agent that can host one (reviewer, docs and Hub agents cannot).",
    }),
    name: z.string().trim().min(1).max(MAX_NAME_CHARS).optional().openapi({
      description: 'Session title. Defaults to the start of the prompt.',
    }),
    mode: z.enum(BACKGROUND_SESSION_MODES).optional().openapi({
      description:
        'Finalize level (`manual`/`review`/`push`/`merge`) or session mode (`consult`/`scoping`/`skill-builder`). Defaults to the project default.',
    }),
    modeChosen: z.boolean().optional().openapi({
      description:
        "True when the person picked `mode` on the forward card. An epic manager's forward card starts its worker at the epic's level unless the mode was chosen.",
    }),
    engine: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    skills: z.array(z.string().min(1)).max(20).optional().openapi({
      description: 'Skills preloaded into the first turn.',
    }),
    runner: z
      .object({ kind: z.literal('desktop'), machineId: z.string().trim().min(1).max(200) })
      .optional()
      .openapi({
        description:
          "Run the new session on this desktop machine instead of the cloud: the caller's own connected machine with a folder linked to the project. The prompt is the caller's first message there. A forward that starts an epic card's worker runs where the epic's run target says; a `runner` on it must name that machine.",
      }),
    idempotencyKey: z.string().trim().min(1).max(MAX_IDEMPOTENCY_KEY_CHARS).optional().openapi({
      description:
        'At most one session per acting user and key. A repeat with the same project, prompt and agent returns the session the first request started (200); a different payload is refused (409 `idempotency_key_reused`). Session forward cards send one per card so two tabs or devices cannot both start it.',
    }),
  })
  .openapi('DispatchSessionRequest');

export type DispatchSessionRequest = z.infer<typeof DispatchSessionRequestSchema>;

const DispatchSessionResponse = registerComponent(
  'DispatchSessionResponse',
  z
    .object({
      sessionId: z.string(),
      agentId: z.string(),
      projectId: z.string(),
      name: z.string(),
      mode: z.enum(BACKGROUND_SESSION_MODES).openapi({
        description:
          "The control the session actually started with. On an `idempotencyKey` repeat this is the first request's mode, which can differ from the mode this request asked for.",
      }),
      skippedSkills: z.array(z.string()),
      ref: z.string().openapi({
        description:
          'Chat ref token (`@[name](session:id)`) that renders as a live session chip in chat and assistant replies.',
      }),
    })
    .openapi({ description: 'The started session. Its first turn streams in the background.' }),
);

const ErrorResponse = z.object({ error: z.string(), code: z.string().optional() });
const errorContent = { 'application/json': { schema: ErrorResponse } };

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/sessions/dispatch',
  tags: ['Sessions'],
  summary: 'Start a session on a project agent with a first prompt',
  description:
    'Creates the session as the acting user (or the calling session owner on the global key), sends the prompt, and returns once the session exists. The turn runs in the background.',
  request: {
    params: z.object({ projectId: z.string() }),
    body: { content: { 'application/json': { schema: DispatchSessionRequestSchema } } },
  },
  responses: {
    201: {
      description: 'Session created and first turn started.',
      content: { 'application/json': { schema: DispatchSessionResponse } },
    },
    200: {
      description:
        'A repeat of an `idempotencyKey` already used by this user: the session the first request started (DispatchSessionResponse body).',
    },
    400: {
      description:
        'Invalid body, agent or mode, or a `runner` mode the machine cannot run (`desktop_runner_unavailable`).',
      content: errorContent,
    },
    401: { description: 'No user identity to own the session.', content: errorContent },
    403: {
      description:
        'The calling Orchestrate session belongs to another user (`parent_session_forbidden`), or `runner` names a machine of someone other than the caller (`desktop_runner_unavailable`).',
      content: errorContent,
    },
    404: { description: 'Project not found or not visible.', content: errorContent },
    409: {
      description:
        '`idempotencyKey` reused with a different payload (`idempotency_key_reused`), the calling Orchestrate session is archived (`parent_session_archived`), the calling Epic mode session has no epic yet (`epic_required`), an epic manager asked for anything but a forward card naming a card on its epic (`epic_forward_invalid`), the `runner` machine is not connected or has no folder for the project, or names a place other than the epic run target for the worker of an epic card (`desktop_runner_unavailable`), the project moved to its Hub and the forward would start the worker of an epic card (`project_transfer_locked`), the desktop project is linked to a Hub and has no folder on this computer yet (`project_folder_required`), or the worker for that card could not start (`epic_card_machine_wait` while the epic machine cannot take it, `epic_card_paused`, `epic_card_ineligible`, `epic_card_cap`, `epic_card_held`, `epic_card_retry_cap`, `epic_card_no_agent`, `epic_card_agent_busy`).',
      content: errorContent,
    },
    503: { description: 'Session dispatch is not ready.', content: errorContent },
  },
});

const StartInEpicRequestSchema = z
  .object({
    fromSessionId: z.string().trim().min(1).max(200).optional().openapi({
      description:
        "The Epic mode session the card was started from. The new session shows on its session rail when the caller owns it and it is linked to the card's epic; otherwise on the caller's own session for that epic, if any.",
    }),
  })
  .openapi('StartInEpicRequest');

/**
 * The epic session a card started by hand shows under: the one it was started
 * from, else the epic's manager, else the latest one planning it. Only a live
 * session of the same user that shows its own workers counts; under any other
 * the new session would be hidden.
 */
function epicSessionForStart(
  stmts: Pick<RouteDeps['stmts'], 'getSession' | 'getLatestEpicPlanningSession'>,
  epic: KanbanEpicRow,
  ownerUserId: string,
  fromSessionId: string | undefined,
): string | null {
  const byId = (id: string | null | undefined) =>
    id ? (stmts.getSession.get(id) as SessionRow | undefined) : undefined;
  const candidates = [
    byId(fromSessionId),
    byId(epic.manager_session_id),
    stmts.getLatestEpicPlanningSession.get(epic.id) as SessionRow | undefined,
  ];
  const match = candidates.find(
    (session) =>
      session &&
      !session.deleted_at &&
      session.owner_user_id === ownerUserId &&
      (session.linked_epic_id === epic.id || session.id === epic.manager_session_id) &&
      orchestrateRailParentId(session) === session.id,
  );
  return match?.id ?? null;
}

registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/board/cards/{cardId}/start-in-epic',
  tags: ['Board'],
  summary: "Start one epic card's worker session",
  description:
    "Starts a session for one To Do card on an epic, owned by the caller, with the epic's target branch, run target, phase model and Finalize level. The epic does not have to be running, and its ticket caps, phase order, holds and open spec decisions do not apply. Moves the card to In Progress. Only a person may call it. On a project with the self-running option on, a call the desktop app passes on for an agent, or one with a personal API key that does not say a person sent it, is automatic work instead: the epic must be running, a supervised project needs a person's approval of the plan, the epic's limits apply, and the session is owned by the project's owner.",
  request: {
    params: z.object({ projectId: z.string(), cardId: z.string() }),
    body: { content: { 'application/json': { schema: StartInEpicRequestSchema } } },
  },
  responses: {
    201: {
      description: 'Session created and first turn started.',
      content: {
        'application/json': {
          schema: z.object({
            sessionId: z.string(),
            agentId: z.string(),
            name: z.string(),
            mode: z.string(),
          }),
        },
      },
    },
    400: { description: 'Invalid body.', content: errorContent },
    401: { description: 'No user identity to own the session.', content: errorContent },
    403: { description: 'An agent made the request (`person_required`).', content: errorContent },
    404: { description: 'Project, card or epic not found.', content: errorContent },
    409: {
      description:
        'The card cannot start: not in To Do, blocked, or already being worked on (`epic_card_ineligible`), the epic machine cannot take it (`epic_card_machine_wait`), the caller has no login for the engine (`epic_card_no_account_credentials`), no agent takes epic cards (`epic_card_no_agent`), the project moved to its Hub (`project_transfer_locked`), or it has no folder on this computer yet (`project_folder_required`). For automatic work also: the epic is not running or the project holds automatic work (`epic_card_paused`), the epic is at its limit (`epic_card_cap`, `epic_card_agent_busy`), or the card is held or out of retries (`epic_card_held`, `epic_card_retry_cap`).',
      content: errorContent,
    },
    503: { description: 'Epic worker starts are not ready.', content: errorContent },
  },
});

interface DispatchKeyRow {
  request_hash: string;
  session_id: string | null;
  agent_id: string | null;
  project_id: string | null;
  name: string | null;
  skipped_skills: string | null;
  mode: string | null;
}

function parseSkippedSkills(raw: string | null): string[] {
  try {
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/** Session title from the prompt's first line. */
export function sessionNameFromPrompt(prompt: string): string {
  const line = prompt.trim().split('\n')[0]?.trim() ?? '';
  if (line.length <= 60) return line || 'New session';
  return `${line.slice(0, 57).trimEnd()}...`;
}

export type SessionDispatchDeps = Pick<RouteDeps, 'stmts'> & Partial<Pick<RouteDeps, 'broadcast'>>;

export default function createSessionDispatchRoutes(
  deps: Pick<RouteDeps, 'findProject'> & SessionDispatchDeps,
): Router {
  const router = Router();

  router.post('/api/projects/:projectId/sessions/dispatch', (req: Request, res: Response) => {
    const project = deps.findProject(String(req.params.projectId));
    if (
      !project ||
      isInternalSystemProject(project) ||
      !canViewProject(project, resolveVisibilityCaller(req))
    ) {
      res.status(404).json({ error: 'Project not found', code: 'project_not_found' });
      return;
    }
    const parsed = DispatchSessionRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid request',
        code: 'invalid_request',
      });
      return;
    }
    const ownerUserId = resolveGoogleConnectionUserId(req, { getSession: deps.stmts?.getSession });
    if (!ownerUserId) {
      res.status(401).json({
        error: 'A user identity is required to own the session',
        code: 'authentication_required',
      });
      return;
    }
    // The spawn-bound session id wins over the caller-controlled header, the
    // same precedence the owner resolution above uses.
    const callingSessionId =
      (req as AuthenticatedRequest).authSpawnSessionId?.trim() ||
      req.get('X-Agent-Hub-Session-Id')?.trim() ||
      '';
    const callingSession = callingSessionId
      ? (deps.stmts.getSession.get(callingSessionId) as SessionRow | undefined)
      : undefined;
    const outcome = dispatchProjectSession(deps, {
      project,
      body: parsed.data,
      ownerUserId,
      callingSession,
      // Only a person may start a session on their machine; an agent's key is not one.
      callerUserId: desktopCallerUserId(req),
      sentByPerson: promptSender(req, project)._sentByPerson,
    });
    res.status(outcome.status).json(outcome.body);
  });

  router.post(
    '/api/projects/:projectId/board/cards/:cardId/start-in-epic',
    (req: Request, res: Response) => {
      const project = deps.findProject(String(req.params.projectId));
      if (
        !project ||
        isInternalSystemProject(project) ||
        !canViewProject(project, resolveVisibilityCaller(req))
      ) {
        res.status(404).json({ error: 'Project not found', code: 'project_not_found' });
        return;
      }
      const parsed = StartInEpicRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid request',
          code: 'invalid_request',
        });
        return;
      }
      // Agents start epic workers through the manager's forward cards, which
      // hold them to the epic's caps and order.
      if (isAgentCredentialRequest(req)) {
        res.status(403).json({
          error: 'Only a person can start an epic card this way',
          code: 'person_required',
        });
        return;
      }
      const ownerUserId = resolveGoogleConnectionUserId(req);
      if (!ownerUserId) {
        res.status(401).json({
          error: 'A user identity is required to own the session',
          code: 'authentication_required',
        });
        return;
      }
      if (getLinkTransfer(project.id)?.phase === 'archived') {
        res.status(409).json({
          error:
            'This project moved to its Hub, so its board is read-only on this computer. Start this card from the Hub.',
          code: 'project_transfer_locked',
        });
        return;
      }
      const folderRefusal = localSessionFolderRefusal(project);
      if (folderRefusal) {
        res.status(409).json(folderRefusal);
        return;
      }
      const start = getEpicWorkerStarter();
      if (!start) {
        res.status(503).json({ error: 'Epic worker starts are not available', code: 'not_ready' });
        return;
      }
      // The desktop app's gateway passes an agent's call on with the person's own
      // key, so the check above lets it through. On a self-running project it is
      // automatic work: held to the plan approval and the epic's limits, and run
      // as the project's owner.
      const startedByPerson = !project.autonomy?.enabled || isPersonStart(req);
      const runAsUserId = (startedByPerson ? null : automaticWorkOwner(project)) ?? ownerUserId;
      const cardId = String(req.params.cardId);
      const card = deps.stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined;
      const epic = card?.epic_id
        ? (deps.stmts.getKanbanEpic.get(card.epic_id) as KanbanEpicRow | undefined)
        : undefined;
      const started = start({
        projectId: project.id,
        cardId,
        ownerUserId: runAsUserId,
        parentSessionId: epic
          ? epicSessionForStart(deps.stmts, epic, runAsUserId, parsed.data.fromSessionId)
          : null,
        startedByPerson,
      });
      if (started.status === 'refused') {
        res.status(started.code === 'not_found' ? 404 : 409).json({
          error: started.error,
          code: `epic_card_${started.code}`,
        });
        return;
      }
      res.status(201).json({
        sessionId: started.sessionId,
        agentId: started.agentId,
        name: started.name,
        mode: started.mode,
      });
    },
  );

  return router;
}

/**
 * Tell the owner's clients a forward card started a session, whoever started
 * it (a press on any device, or the server's Auto start countdown), so every
 * open copy of the card stops counting down and shows the session.
 */
/**
 * A forward card of a chat here started on another server (the Hub, through
 * `holdLocalForward`): tell this computer's clients, as a local start would.
 */
export function publishForwardStartedElsewhere(
  deps: SessionDispatchDeps,
  idempotencyKey: string,
  ownerUserId: string,
  started: { sessionId: string; agentId: string; name: string; mode: string },
): void {
  const forwardedFrom = parseSessionForwardDispatchKey(idempotencyKey);
  if (forwardedFrom && deps.broadcast) {
    publishSessionNeedsInput(forwardedFrom.sessionId, deps.stmts, deps.broadcast);
  }
  publishForwardStarted(deps, idempotencyKey, ownerUserId, started);
}

function publishForwardStarted(
  deps: SessionDispatchDeps,
  idempotencyKey: string,
  ownerUserId: string,
  started: { sessionId: string; agentId: string; name: string; mode: string },
): void {
  const forwardedFrom = parseSessionForwardDispatchKey(idempotencyKey);
  if (!forwardedFrom || !deps.broadcast) return;
  deps.broadcast({
    type: SESSION_FORWARD_STARTED_EVENT,
    sessionId: forwardedFrom.sessionId,
    ownerUserId,
    dispatchKey: idempotencyKey,
    started,
  });
}

export interface SessionDispatchOutcome {
  status: number;
  body: Record<string, unknown>;
}

const reply = (status: number, body: Record<string, unknown>): SessionDispatchOutcome => ({
  status,
  body,
});

const WORKER_LEVELS = new Set<string>(FINALIZE_AUTOMATION_LEVELS);

/** The level a person picked on an epic forward card, or null to use the epic's. */
export function chosenEpicWorkerLevel(
  body: Pick<DispatchSessionRequest, 'mode' | 'modeChosen'>,
): FinalizeAutomationLevel | null {
  if (!body.modeChosen || !body.mode || !WORKER_LEVELS.has(body.mode)) return null;
  return body.mode as FinalizeAutomationLevel;
}

/**
 * Start a session on a project agent as `ownerUserId`. Shared by the dispatch
 * route and the server-side Orchestrate auto start, so both honor the same
 * idempotency key and Orchestrate parent rules. `callingSession` is the chat
 * the request came from; an Orchestrate chat becomes the worker's parent.
 */
export function dispatchProjectSession(
  deps: SessionDispatchDeps,
  args: {
    project: Project;
    body: DispatchSessionRequest;
    ownerUserId: string;
    callingSession: SessionRow | undefined;
    /** The signed-in person making the request; needed to run on their machine. */
    callerUserId?: string | null;
    /** The person calling submitted the prompt themselves. */
    sentByPerson?: boolean;
  },
): SessionDispatchOutcome {
  const { project, body, ownerUserId, callingSession } = args;
  const name = body.name ?? sessionNameFromPrompt(body.prompt);
  // The same checks ran when the agent posted the card (`postedForwardRefusal`).
  const caller = checkForwardCaller({
    project,
    callingSession,
    ownerUserId,
    agentId: body.agentId ?? null,
  });
  if (!caller.ok) {
    return reply(caller.refusal.status, {
      error: caller.refusal.error,
      code: caller.refusal.code,
    });
  }
  const { sessionAgentId, spawnedFromSessionId } = caller;
  // Claim the key before dispatching. Dispatch runs synchronously, so a
  // second request for the key always finds the claim already completed.
  const idempotencyKey = body.idempotencyKey ?? null;
  if (idempotencyKey) {
    const requestHash = createHash('sha256')
      .update(JSON.stringify([project.id, body.prompt, body.agentId ?? null]))
      .digest('hex');
    deps.stmts.pruneSessionDispatchKeys.run();
    const claimed =
      deps.stmts.claimSessionDispatchKey.run(ownerUserId, idempotencyKey, requestHash).changes > 0;
    if (!claimed) {
      const prior = deps.stmts.getSessionDispatchKey.get(ownerUserId, idempotencyKey) as
        | DispatchKeyRow
        | undefined;
      // This computer handed the key to its Hub (`holdLocalForward`): the card
      // starts only there, and its record shows the Hub session once known.
      const heldForHub = prior?.request_hash === HUB_FORWARD_HASH;
      if (heldForHub && !prior.session_id) {
        return reply(409, {
          error:
            'This card was sent to the Hub, so it can only start there. Start it again with Runs on: Hub.',
          code: 'dispatch_in_progress',
        });
      }
      if (!prior || (!heldForHub && prior.request_hash !== requestHash)) {
        return reply(409, {
          error: 'This idempotency key was already used for a different request',
          code: 'idempotency_key_reused',
        });
      }
      if (!prior.session_id) {
        return reply(409, {
          error: 'A session for this request is already starting',
          code: 'dispatch_in_progress',
        });
      }
      const priorName = prior.name || name;
      publishForwardStarted(deps, idempotencyKey, ownerUserId, {
        sessionId: prior.session_id,
        agentId: prior.agent_id || '',
        name: priorName,
        mode: prior.mode ?? 'manual',
      });
      return reply(200, {
        sessionId: prior.session_id,
        agentId: prior.agent_id || '',
        projectId: prior.project_id || project.id,
        name: priorName,
        mode: prior.mode as BackgroundSessionMode,
        skippedSkills: parseSkippedSkills(prior.skipped_skills),
        ref: formatHubChatRefToken(priorName, 'session', prior.session_id) ?? '',
      });
    }
  }
  // Checked after the key lookup so a replay still returns the session it
  // made; every caller (HTTP, Orchestrate Auto start, correction checks) goes
  // through here.
  const folderRefusal = body.runner ? null : localSessionFolderRefusal(project);
  if (folderRefusal) {
    if (idempotencyKey) deps.stmts.releaseSessionDispatchKey.run(ownerUserId, idempotencyKey);
    return reply(409, folderRefusal);
  }
  // A forward card from an epic manager that names a card starts that card's
  // worker: claimed, linked to the card, and parented to the manager.
  const epicTarget = resolveEpicForwardTarget(deps.stmts, callingSession, idempotencyKey, {
    agentId: body.agentId ?? null,
    prompt: body.prompt,
  });
  const targetRefusal = forwardTargetRefusal(deps.stmts, { project, epicTarget, sessionAgentId });
  if (targetRefusal) {
    if (idempotencyKey) deps.stmts.releaseSessionDispatchKey.run(ownerUserId, idempotencyKey);
    return reply(targetRefusal.status, { error: targetRefusal.error, code: targetRefusal.code });
  }
  // An epic card's worker runs where the epic's run target says. A `runner`
  // on its forward may only repeat that machine; it never picks another place.
  if (epicTarget.kind === 'card' && body.runner) {
    const target = epicRunTarget(epicTarget.epic);
    if (!target || target.machineId !== body.runner.machineId) {
      if (idempotencyKey) deps.stmts.releaseSessionDispatchKey.run(ownerUserId, idempotencyKey);
      return reply(409, {
        error: `This epic's workers run ${target ? `on ${runTargetMachineLabel(target)}` : 'in the cloud'}. Change the epic's run target to start them somewhere else.`,
        code: 'desktop_runner_unavailable',
      });
    }
  }
  // Session forward to the person's own machine.
  let desktopRunner: { machineId: string; machineName: string } | null = null;
  if (body.runner && epicTarget.kind !== 'card') {
    const agent = pickBackgroundSessionAgent(project, sessionAgentId);
    const control = isBackgroundSessionMode(body.mode)
      ? body.mode
      : defaultBackgroundSessionModeForProject(project);
    const check = checkDesktopRunForward({
      callerUserId: args.callerUserId ?? null,
      ownerUserId,
      machineId: body.runner.machineId,
      projectId: project.id,
      agentRole: agent?.role ?? null,
      sessionMode: resolveBackgroundSessionControl(control, project).sessionMode,
      workflowProject: isWorkflowProject(project),
    });
    if (!check.ok) {
      if (idempotencyKey) deps.stmts.releaseSessionDispatchKey.run(ownerUserId, idempotencyKey);
      return reply(check.status, { error: check.error, code: check.code });
    }
    desktopRunner = { machineId: check.machineId, machineName: check.machineName };
  }
  try {
    if (epicTarget.kind === 'card') {
      const start = getEpicWorkerStarter();
      if (!start) throw new Error('Epic worker starts are not available');
      const started = start({
        projectId: project.id,
        cardId: epicTarget.card.id,
        agentId: sessionAgentId,
        prompt: body.prompt,
        ownerUserId,
        parentSessionId: callingSession?.id ?? null,
        finalizeLevel: chosenEpicWorkerLevel(body),
      });
      if (started.status === 'refused') {
        if (idempotencyKey) deps.stmts.releaseSessionDispatchKey.run(ownerUserId, idempotencyKey);
        return reply(started.code === 'not_found' ? 404 : 409, {
          error: started.error,
          code: `epic_card_${started.code}`,
        });
      }
      const workerName = started.name.slice(0, MAX_NAME_CHARS);
      if (idempotencyKey) {
        deps.stmts.completeSessionDispatchKey.run(
          started.sessionId,
          started.agentId,
          project.id,
          workerName,
          JSON.stringify([]),
          started.mode,
          ownerUserId,
          idempotencyKey,
        );
        const forwardedFrom = parseSessionForwardDispatchKey(idempotencyKey);
        if (forwardedFrom && deps.broadcast) {
          publishSessionNeedsInput(forwardedFrom.sessionId, deps.stmts, deps.broadcast);
        }
        publishForwardStarted(deps, idempotencyKey, ownerUserId, {
          sessionId: started.sessionId,
          agentId: started.agentId,
          name: workerName,
          mode: started.mode,
        });
      }
      return reply(201, {
        sessionId: started.sessionId,
        agentId: started.agentId,
        projectId: project.id,
        name: workerName,
        mode: started.mode as BackgroundSessionMode,
        skippedSkills: [],
        ref: formatHubChatRefToken(workerName, 'session', started.sessionId) ?? '',
      });
    }
    const result = dispatchBackgroundAgentSession(
      project,
      {
        id: randomUUID(),
        name,
        prompt: body.prompt,
        ownerUserId,
        sessionAgentId,
        sessionMode: body.mode ?? null,
        engine: body.engine ?? null,
        model: body.model ?? null,
        skills: body.skills ?? [],
        runAsSession: true,
      },
      {
        sessionName: name,
        ...(args.sentByPerson ? { sentByPerson: true } : {}),
        ...(spawnedFromSessionId ? { spawnedFromSessionId } : {}),
        ...(desktopRunner
          ? { desktopRunner: { ...desktopRunner, senderUserId: ownerUserId } }
          : {}),
      },
    );
    if (idempotencyKey) {
      deps.stmts.completeSessionDispatchKey.run(
        result.sessionId,
        result.agentId,
        project.id,
        name,
        JSON.stringify(result.skippedSkills ?? []),
        result.mode,
        ownerUserId,
        idempotencyKey,
      );
      // A launched forward card no longer needs the human, so the chat
      // that posted it can leave "Needs your input".
      const forwardedFrom = parseSessionForwardDispatchKey(idempotencyKey);
      if (forwardedFrom && deps.broadcast) {
        publishSessionNeedsInput(forwardedFrom.sessionId, deps.stmts, deps.broadcast);
      }
      // A card tapped in a hub channel reports its session's turns back there.
      if (forwardedFrom) {
        const relayed = recordHubRelayFromCallingSession({
          callingSessionId: forwardedFrom.sessionId,
          startedSessionId: result.sessionId,
          ownerUserId,
          mode: result.mode,
        });
        const row = relayed ? (deps.stmts.getSession.get(result.sessionId) as SessionRow) : null;
        if (relayed && row) {
          deps.broadcast?.(hubRelaySessionEvent({ ...row }, relayed.channelSessionId));
        }
      }
      publishForwardStarted(deps, idempotencyKey, ownerUserId, {
        sessionId: result.sessionId,
        agentId: result.agentId,
        name,
        mode: result.mode,
      });
    }
    return reply(201, {
      sessionId: result.sessionId,
      agentId: result.agentId,
      projectId: project.id,
      name,
      mode: result.mode,
      skippedSkills: result.skippedSkills,
      ref: formatHubChatRefToken(name, 'session', result.sessionId) ?? '',
    });
  } catch (err) {
    if (idempotencyKey) {
      deps.stmts.releaseSessionDispatchKey.run(ownerUserId, idempotencyKey);
    }
    if (err instanceof BackgroundSessionDispatchError) {
      const status = err.code === 'no_hook' ? 503 : 400;
      return reply(status, { error: err.message, code: err.code });
    }
    throw err;
  }
}
