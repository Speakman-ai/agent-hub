/**
 * The acceptance case gate. With the project setting `acceptanceCases` on, the
 * first turn of a session that may write code waits until its case list is
 * approved or decided not to be needed.
 *
 * `handleChat` asks `sessionCaseGateDecision` before it starts a turn. A held
 * message goes into the session's own message queue, which does not drain while
 * the session is held. That gives it everything a queued message has: it is
 * stored once, shows as queued with a Cancel button on every client, is kept by
 * Stop for the next turn, survives a restart, and remembers the device it came
 * from. `reviewSessionCaseHold` then moves the session on:
 *
 *   list approved or not needed          release the turn
 *   no list, a stale one, a failed draft draft it (`card-case-drafting.ts`)
 *   a draft, approval `auto`             approve it and release
 *   a draft, approval `person`           ask the owner, and stop
 *   drafting failed, `person`            ask the owner, and stop
 *   drafting failed twice, `auto`        say so, and release without cases
 *
 * It only looks at stored state, so it can run any number of times: after every
 * change of the list, when the approval setting changes, and from the queue drain
 * at boot and on its regular sweep, which is what picks a session up again after
 * a restart or an organization switch.
 *
 * A turn the desktop app runs for a Hub session is held here on the Hub, before
 * it is sent. The desktop app's own server never holds such a turn again.
 *
 * Cases belong to a request, not to a message or a session. The list stores which
 * one it was made for, and `followQueue` compares that with what would build now
 * before anything is done with the list. So it does not matter how the request
 * changed: edited, cancelled, moved in the queue, added to after Stop, or asked
 * after other conversation. The turn is compared once more when it starts.
 *
 * `approvedAcceptanceCases` is how a turn that went ahead reads its cases.
 */
import { randomUUID } from 'crypto';
import {
  AcceptanceCaseError,
  abandonAcceptanceCaseDraft,
  acceptanceCaseTargetForSession,
  acceptanceCasesFitRequest,
  approveAcceptanceCases,
  bindAcceptanceCasesToRequest,
  getAcceptanceCases,
  markAcceptanceCasesNotNeeded,
  onAcceptanceCasesChanged,
  type AcceptanceCaseDraftClaim,
  type AcceptanceCaseTarget,
} from './card-acceptance-cases.js';
import {
  acceptanceCaseDraftFinished,
  startAcceptanceCaseDraft,
  type AcceptanceCaseDraftingDeps,
  type StartAcceptanceCaseDraftOptions,
} from './card-case-drafting.js';
import { currentDbHandle, getDb, getStmts } from './db.js';
import { desktopRunnerSystemPromptFor } from './desktop-runner/turn-context.js';
import { getProjectMode } from './project-mode.js';
import {
  caseRequest,
  caseRequestKey,
  holdSessionForCases,
  updateSessionCaseGate,
} from './session-case-holds.js';
import { sessionCaseGate, type CaseQuestion } from './session-case-wait.js';
import { waitForSessionWorktreeLockRelease } from './session-worktree-lock.js';
import { publishSessionNeedsInput } from './session-needs-input.js';
import { recomputeSessionState } from './session-state.js';
import type { Agent, ChatMessage, KanbanCardRow, Project, RouteDeps, SessionRow } from './types.js';
import {
  acceptanceCaseSettings,
  type AcceptanceCaseList,
} from '../shared/utils/acceptanceCases.js';
import { caseApprovalOf, sessionHasCaseApproval } from '../shared/utils/acceptanceCaseReview.js';

export interface SessionCaseGateDeps extends AcceptanceCaseDraftingDeps {
  findAgent: RouteDeps['findAgent'];
  drainQueue: (sessionId: string) => void;
  /** Tests shorten these. */
  timing?: StartAcceptanceCaseDraftOptions['timing'];
}

/** `metadata.kind` of the gate's notices in the transcript. */
export const CASE_GATE_NOTE_KIND = 'acceptance_case_gate';

/** Drafts tried for an auto-approving session before it builds without cases. */
const AUTO_DRAFT_ATTEMPTS = 2;

let deps: SessionCaseGateDeps | null = null;

/** Without this no session is held. */
export function configureSessionCaseGate(next: SessionCaseGateDeps | null): void {
  deps = next;
  known.clear();
  onAcceptanceCasesChanged(next ? onListChanged : null);
}

function onListChanged(target: AcceptanceCaseTarget): void {
  const sessionId =
    target.cardId === null
      ? target.sessionId
      : (getStmts().getKanbanCard.get(target.cardId) as KanbanCardRow | undefined)?.session_id;
  if (sessionId) void reviewSessionCaseHold(sessionId);
}

const isHeld = (sessionId: string): boolean =>
  sessionCaseGate(getStmts(), sessionId)?.status === 'holding';

const frontOfQueue = (sessionId: string): string | null =>
  (getStmts().getNextQueuedMessage.get(sessionId) as { id: string } | undefined)?.id ?? null;

/** Stands in `waived_key` for the request of a described card. */
const CARD_REQUEST = 'card';

const isSettled = (list: AcceptanceCaseList): boolean =>
  list.state === 'approved' || list.state === 'not_needed';

/** The parts of a chat message that say what started the turn. */
type TurnFlags = ChatMessage & {
  _autoContinuation?: boolean;
  _persistedUserMsgId?: string;
  _backgroundShellWake?: boolean;
  _sessionPollerRun?: boolean;
  _epicManagerWake?: boolean;
  _hubRelayWake?: boolean;
};

/**
 * `hold`: keep the message until the cases are decided. `pass`: this is the
 * session's first build turn and it may start; the caller records that with
 * `markSessionCaseGatePassed`. `skip`: the gate has no say in this turn.
 */
export function sessionCaseGateDecision(input: {
  session: SessionRow | null | undefined;
  agent: Pick<Agent, 'role'>;
  project: Project;
  msg: TurnFlags;
}): 'hold' | 'pass' | 'skip' {
  const { session, msg } = input;
  if (!deps || !session) return 'skip';
  // Parts of a turn that already runs, retries of one, and Finalize's own turns.
  if (msg._autoContinuation || msg._multiAgentInternal || msg._finalizeInternal) return 'skip';
  if (msg._skipUserMessagePersist && msg._persistedUserMsgId) return 'skip';
  if (desktopRunnerSystemPromptFor(session.id) !== undefined) return 'skip';
  const gate = sessionCaseGate(getStmts(), session.id);
  if (gate?.status === 'passed') return 'skip';
  const context = {
    agentRole: input.agent.role,
    workflowProject: getProjectMode(input.project) === 'workflow',
  };
  if (!sessionHasCaseApproval(session, context)) return 'skip';
  if (gate?.status === 'holding') return 'hold';
  // They go on with work of an earlier turn.
  if (msg._sessionPollerRun || msg._backgroundShellWake) return 'skip';
  if (msg._epicManagerWake || msg._hubRelayWake) return 'skip';
  if (!acceptanceCaseSettings(input.project).on) return 'pass';
  // The released message goes first.
  if (gate?.status === 'released' && !msg._fromQueue && frontOfQueue(session.id)) return 'hold';
  const target = acceptanceCaseTargetForSession(session.id, input.project.id);
  const key = caseRequestKey(caseRequest(currentDbHandle(), target, msg.content));
  if (gate?.status === 'released' && gate.waived_key === (key ?? CARD_REQUEST)) return 'pass';
  const fits = acceptanceCasesFitRequest(target, key);
  return fits && isSettled(getAcceptanceCases(target)) ? 'pass' : 'hold';
}

/** Hold the message, which the caller has just put in the queue, and start on its cases. */
export function holdTurnForCases(sessionId: string, messageId: string, msg: ChatMessage): void {
  const before = sessionCaseGate(getStmts(), sessionId)?.status;
  if (before === 'holding') return;
  // It waits behind the released message, which is checked when it starts.
  if (before === 'released' && frontOfQueue(sessionId) !== messageId) return;
  const { _seedTurn, _fromAutonomousDispatch, hookSpecificOutput } = msg;
  // Callbacks are done by now, and `extraEnv` holds secrets: chat.ts gets it again.
  holdSessionForCases(sessionId, messageId, {
    _seedTurn,
    _fromAutonomousDispatch,
    hookSpecificOutput,
  });
  known.add(sessionId);
  followQueue(sessionId);
  announce(sessionId);
  // After the caller has let go of the session's locks.
  setImmediate(() => void reviewSessionCaseHold(sessionId));
}

/**
 * Whether the queue has to wait. Asking also picks the session up where a
 * restart or an organization switch left it.
 */
export function sessionCaseHoldBlocksQueue(sessionId: string): boolean {
  if (!deps || !isHeld(sessionId)) return false;
  followQueue(sessionId);
  void reviewSessionCaseHold(sessionId);
  return true;
}

/** Tell every client and the epic manager what the session waits for now. */
function announce(sessionId: string): void {
  const broadcast = deps?.broadcast;
  if (!broadcast) return;
  const stmts = getStmts();
  const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
  publishSessionNeedsInput(sessionId, stmts, broadcast);
  recomputeSessionState(stmts, sessionId, { agentId: session?.agent_id ?? null, broadcast });
  const card = stmts.getKanbanCardBySession.get(sessionId) as KanbanCardRow | undefined;
  const projectId = session && card && deps?.findAgent(session.agent_id)?.project.id;
  if (projectId) broadcast({ type: 'kanban_update', projectId });
}

function note(sessionId: string, content: string): void {
  const id = randomUUID();
  const metadata = JSON.stringify({ kind: CASE_GATE_NOTE_KIND });
  getStmts().addMessage.run(
    ...[id, sessionId, 'system', content, null, null],
    ...[null, metadata, null, null, null],
  );
  deps?.broadcast?.({
    type: 'message',
    message: {
      ...{ id, session_id: sessionId, role: 'system', content, metadata },
      created_at: new Date().toISOString(),
    },
  });
}

const QUESTIONS: Record<CaseQuestion, (error: string | null) => string> = {
  cases: () =>
    'Approve the acceptance cases before I build this. You can edit them first, or mark them as not needed. Your message waits until you decide.',
  nothing_to_test: () =>
    'This change seems to have nothing to test. Mark the acceptance cases as not needed to start the build, or add cases and approve them. Your message waits until you decide.',
  failed: (error) =>
    `The acceptance cases could not be drafted${error ? `: ${error}` : '.'} Draft them again, write them yourself, or mark them as not needed. Your message waits until you decide.`,
};

/** The sessions this process has held or looked at. */
const known = new Set<string>();

/** Stop for the owner. The question is written down once, not on every review. */
function ask(sessionId: string, question: CaseQuestion, error: string | null = null): void {
  const afterRestart = !known.has(sessionId);
  known.add(sessionId);
  if (sessionCaseGate(getStmts(), sessionId)?.asked !== question) {
    updateSessionCaseGate(sessionId, { asked: question });
    note(sessionId, QUESTIONS[question](error));
  } else if (afterRestart) {
    // Clients read the state when they connect; announcing it would notify again.
    return;
  }
  announce(sessionId);
}

/** Let the queue drain. The turn itself records that it went ahead. */
function release(sessionId: string): void {
  known.delete(sessionId);
  updateSessionCaseGate(sessionId, { status: 'released' });
  announce(sessionId);
  // A checkout still being set up would refuse the drain, until the next sweep.
  void waitForSessionWorktreeLockRelease(sessionId).then(() => deps?.drainQueue(sessionId));
}

function buildWithoutCases(sessionId: string, error: string | null): void {
  const text = `The acceptance cases could not be drafted${error ? ` (${error.replace(/\.$/, '')})` : ''}, so the session builds without them. QA in Finalize, when it is on, plans its cases from the finished change.`;
  note(sessionId, text);
  const card = getStmts().getKanbanCardBySession.get(sessionId) as KanbanCardRow | undefined;
  const target = acceptanceCaseTargetForSession(sessionId, '');
  const key = caseRequestKey(caseRequest(currentDbHandle(), target));
  updateSessionCaseGate(sessionId, { waived_key: key ?? CARD_REQUEST });
  if (card) getStmts().createKanbanCardComment.run(randomUUID(), card.id, 'system', text);
  release(sessionId);
}

/** The drafts this gate started, by session, so that Stop ends only those. */
const ownDrafts = new Map<string, AcceptanceCaseDraftClaim>();

/** One step for a held session. False once there is nothing left to do for now. */
async function step(sessionId: string): Promise<boolean> {
  const d = deps;
  const stmts = getStmts();
  const gate = sessionCaseGate(stmts, sessionId);
  const session = stmts.getSession.get(sessionId) as SessionRow | undefined;
  // An archived session stays held; restoring it lets the next sweep go on.
  if (!d || gate?.status !== 'holding' || !session || session.deleted_at) return false;
  if (followQueue(sessionId)) return true;
  const found = d.findAgent(session.agent_id);
  if (!found) return false;
  const context = {
    agentRole: found.agent.role,
    workflowProject: getProjectMode(found.project) === 'workflow',
  };
  const target = acceptanceCaseTargetForSession(sessionId, found.project.id);
  const list = getAcceptanceCases(target);
  if (
    isSettled(list) ||
    !acceptanceCaseSettings(found.project).on ||
    !sessionHasCaseApproval(session, context)
  ) {
    release(sessionId);
    return false;
  }

  const failed = () => {
    if (isHeld(sessionId)) updateSessionCaseGate(sessionId, { failures: gate.failures + 1 });
  };
  const db = getDb();
  const underway = acceptanceCaseDraftFinished(target);
  if (underway) {
    announce(sessionId);
    const outcome = await underway;
    if (outcome.kind === 'failed' && getDb() === db) failed();
    return true;
  }

  const auto = caseApprovalOf(session.acceptance_case_approval) === 'auto';
  if (list.state === 'draft') {
    if (!auto) {
      ask(sessionId, list.cases.length > 0 ? 'cases' : 'nothing_to_test');
      return false;
    }
    if (list.cases.length > 0) approveAcceptanceCases(d, target, { approver: { by: 'auto' } });
    else markAcceptanceCasesNotNeeded(d, target, { decider: { by: 'auto' } });
    return true;
  }
  if (auto && gate.failures >= AUTO_DRAFT_ATTEMPTS) {
    buildWithoutCases(sessionId, list.draftError);
    return false;
  }
  // Once asked, what happens to the list is up to the person.
  if (!auto && (gate.failures > 0 || gate.asked)) {
    if (list.draftError || list.cases.length === 0) ask(sessionId, 'failed', list.draftError);
    else ask(sessionId, 'cases');
    return false;
  }

  // Also for a stale list, and for a draft that a restart interrupted.
  const { list: drafting, finished } = startAcceptanceCaseDraft(d, target, { timing: d.timing });
  ownDrafts.set(sessionId, { planId: drafting.planId!, revision: drafting.revision });
  announce(sessionId);
  const outcome = await finished;
  ownDrafts.delete(sessionId);
  if (getDb() !== db) return false;
  if (outcome.kind === 'failed') failed();
  return true;
}

const reviews = new Map<string, { again: boolean; done: Promise<void> }>();

/**
 * Move a held session on as far as it goes. Resolves when it is released or
 * waits for a person. One review runs per session; a call meanwhile makes it
 * look once more.
 */
export function reviewSessionCaseHold(sessionId: string): Promise<void> {
  const running = reviews.get(sessionId);
  if (running) {
    running.again = true;
    return running.done;
  }
  if (!deps || !isHeld(sessionId)) return Promise.resolve();
  const { db } = currentDbHandle();
  const review = { again: false, done: Promise.resolve() };
  review.done = Promise.resolve()
    .then(async () => {
      let conflicts = 0;
      do {
        review.again = false;
        try {
          // Another organization is active: its sweep picks this session up later.
          while (getDb() === db && (await step(sessionId)));
        } catch (e) {
          // Someone changed the list between reading and writing it.
          if (!(e instanceof AcceptanceCaseError) || ++conflicts > 5) throw e;
          review.again = true;
        }
      } while (review.again && getDb() === db);
    })
    .catch((e: unknown) => console.error(`[case-gate] review of ${sessionId} failed:`, e))
    .finally(() => reviews.delete(sessionId));
  reviews.set(sessionId, review);
  return review.done;
}

/** End the draft the gate started for the session, leaving the list as it was. */
function stopSessionCaseDraft(sessionId: string): void {
  const claim = ownDrafts.get(sessionId);
  if (!claim) return;
  ownDrafts.delete(sessionId);
  try {
    abandonAcceptanceCaseDraft({ broadcast: deps?.broadcast }, claim);
  } catch (e) {
    // It ended by itself, or a person took the list over.
    if (!(e instanceof AcceptanceCaseError)) throw e;
  }
}

/**
 * Keep the hold on what will build first: the front of the queue, as it reads
 * now. A list made for another request is removed and drafted again. Returns
 * whether the hold or its list changed.
 */
function followQueue(sessionId: string): boolean {
  const gate = sessionCaseGate(getStmts(), sessionId);
  if (gate?.status !== 'holding') return false;
  const front = frontOfQueue(sessionId);
  if (!front) {
    dropSessionCaseHold(sessionId);
    return true;
  }
  const moved = front !== gate.held_message_id;
  if (moved) updateSessionCaseGate(sessionId, { held_message_id: front });
  const target = acceptanceCaseTargetForSession(sessionId, '');
  const key = caseRequestKey(caseRequest(currentDbHandle(), target));
  const removed = bindAcceptanceCasesToRequest({ broadcast: deps?.broadcast }, target, key);
  if (removed) {
    ownDrafts.delete(sessionId);
    updateSessionCaseGate(sessionId, { failures: 0, asked: null });
  }
  if (moved || removed) announce(sessionId);
  return moved || removed;
}

/** Stop: nothing is held any more. The next build turn is held again. */
export function dropSessionCaseHold(sessionId: string): void {
  const status = deps && sessionCaseGate(getStmts(), sessionId)?.status;
  if (status !== 'holding' && status !== 'released') return;
  updateSessionCaseGate(sessionId, { status: 'dropped' });
  stopSessionCaseDraft(sessionId);
  known.delete(sessionId);
  announce(sessionId);
}

/** After a queued message was edited or cancelled. */
export function onSessionQueueChanged(sessionId: string): void {
  if (deps && followQueue(sessionId)) void reviewSessionCaseHold(sessionId);
}

/** After a project setting changed: turning the cases off lets held sessions go on. */
export function reviewHeldSessionsOfProject(projectId: string): void {
  if (!deps) return;
  const held = getDb()
    .prepare(
      `SELECT g.session_id AS id, s.agent_id AS agentId
         FROM session_case_gates g JOIN sessions s ON s.id = g.session_id
        WHERE g.status = 'holding'`,
    )
    .all() as Array<{ id: string; agentId: string }>;
  for (const { id, agentId } of held) {
    if (deps.findAgent(agentId)?.project.id === projectId) void reviewSessionCaseHold(id);
  }
}

/**
 * The approved acceptance cases of a session: its card's list, else its own. Null
 * when there is none, it is stale or being drafted again, or no cases are needed.
 */
export function approvedAcceptanceCases(
  sessionId: string,
  projectId: string,
): AcceptanceCaseList | null {
  const list = getAcceptanceCases(acceptanceCaseTargetForSession(sessionId, projectId));
  return list.state === 'approved' ? list : null;
}
