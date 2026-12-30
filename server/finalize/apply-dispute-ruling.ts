/**
 * Apply a ruling on a worker's disputed Finalize run (see `dispute-ruling.ts`).
 * Called by `POST /api/sessions/:sessionId/finalize/dispute-ruling`.
 */
import { epicAutomationStartedBy } from '../desktop-runner/turn-policy.js';
import { randomUUID } from 'crypto';
import type { Database } from 'better-sqlite3';
import type {
  BroadcastFn,
  ChatMessage,
  FinalizeRunRow,
  KanbanCardRow,
  MessageRow,
  Project,
  SessionRow,
  Stmts,
} from '../types.js';
import { kickoffSeededTurn } from '../seeded-session-kickoff.js';
import { runningEpicManagerForWorker } from '../epic-worker-manager.js';
import {
  buildAgentRulingNotice,
  buildReviewerRulingMessage,
  readDisputedFindings,
  markDisputeRulingCompleted,
  recordDisputeRuling,
  type DisputeRulingSide,
  type RulingBy,
} from './dispute-ruling.js';
import { markNoticeDecided } from './notice-decision.js';
import type { StartFinalizeRunBackgroundResult } from './trigger-run.js';

export interface ApplyDisputeRulingDeps {
  stmts: Stmts;
  db: Database;
  broadcast: BroadcastFn;
  findProjectForSession: (session: SessionRow) => Project | null;
  /** Settles when the turn ends; acceptance comes through `_onUserMessagePersisted`. */
  dispatchChat: (msg: ChatMessage) => Promise<void>;
  /** Start a fresh Finalize attempt for the worker. */
  startFinalize: (args: {
    project: Project;
    card: KanbanCardRow;
    session: SessionRow;
    triggeredByUserId: string;
  }) => Promise<StartFinalizeRunBackgroundResult>;
}

export interface ApplyDisputeRulingArgs {
  sessionId: string;
  runId: string;
  ruling: DisputeRulingSide;
  note: string;
  /** The session making the call (`X-Agent-Hub-Session-Id`), or null for a person. */
  callerSessionId: string | null;
  /** The person ruling; null for an epic manager or an identity-less key. */
  userId?: string | null;
}

export type ApplyDisputeRulingResult =
  | {
      status: 200;
      body: {
        ok: true;
        ruling: DisputeRulingSide;
        action: 'worker_turn' | 'finalize_started';
        finalize_run_id: string | null;
      };
    }
  | { status: 403 | 404 | 409 | 500; body: { error: string; message: string } };

function fail(
  status: 403 | 404 | 409 | 500,
  error: string,
  message: string,
): ApplyDisputeRulingResult {
  return { status, body: { error, message } };
}

function postNotice(
  deps: Pick<ApplyDisputeRulingDeps, 'stmts' | 'broadcast'>,
  sessionId: string,
  content: string,
  meta: Record<string, unknown>,
): void {
  const id = randomUUID();
  deps.stmts.addMessage.run(
    id,
    sessionId,
    'system',
    content,
    null,
    null,
    null,
    JSON.stringify({ kind: 'finalize_dispute_ruling', ...meta }),
    null,
    null,
    null,
  );
  const row = deps.stmts.getMessageById.get(id) as MessageRow | undefined;
  if (row) deps.broadcast({ type: 'message', sessionId, message: row });
}

export async function applyDisputeRuling(
  deps: ApplyDisputeRulingDeps,
  args: ApplyDisputeRulingArgs,
): Promise<ApplyDisputeRulingResult> {
  const { stmts } = deps;
  const session = stmts.getSession.get(args.sessionId) as SessionRow | undefined;
  if (!session || session.deleted_at) return fail(404, 'not_found', 'Session not found.');

  // An agent session may only rule as the worker's epic manager. In
  // particular a worker cannot rule on its own dispute.
  if (args.callerSessionId) {
    const managed = runningEpicManagerForWorker(stmts, args.sessionId);
    if (!managed || managed.manager.id !== args.callerSessionId) {
      return fail(
        403,
        'not_epic_manager',
        "Only the running epic's manager session can rule on this worker's disputed review.",
      );
    }
  }

  const latest = stmts.getLatestFinalizeRunForSession.get(args.sessionId) as
    | FinalizeRunRow
    | undefined;
  if (!latest || latest.id !== args.runId || latest.status !== 'disputed') {
    return fail(
      409,
      'not_disputed',
      "That run is not the session's latest Finalize run stopped on a disputed review.",
    );
  }

  if (latest.failure_reason === 'qa_disputed') {
    return fail(
      409,
      'qa_dispute',
      'That run stopped on a disputed QA result, which takes no ruling. A person pushes it anyway, or has the change made and runs Finalize again.',
    );
  }

  const findings = readDisputedFindings(deps.db, args.sessionId, args.runId);
  if (findings.length === 0) {
    return fail(409, 'no_disputes', 'No disputed findings are recorded for that run.');
  }

  const card = stmts.getKanbanCardBySession.get(args.sessionId) as KanbanCardRow | undefined;
  const project = deps.findProjectForSession(session);
  if (args.ruling === 'agent' && (!card || !project)) {
    return fail(409, 'no_card', 'The session has no linked card or project to re-run Finalize.');
  }

  const recorded = recordDisputeRuling(deps.db, {
    sessionId: args.sessionId,
    runId: args.runId,
    ruling: args.ruling,
    note: args.note,
    disputes: findings,
    ruledBySessionId: args.callerSessionId,
  });
  if (recorded === 'conflict') {
    return fail(409, 'already_ruled', 'That run was already ruled the other way.');
  }
  if (recorded === 'done') return fail(409, 'already_ruled', 'That run already has a ruling.');
  // A retry of a saved ruling whose continuation failed runs it again; the
  // in-flight guard keeps two concurrent retries from both dispatching.
  if (continuing.has(args.runId)) {
    return fail(409, 'in_progress', 'That ruling is already being applied.');
  }
  continuing.add(args.runId);
  try {
    const result = await runContinuation(deps, args, session, findings, card, project);
    if (result.status === 200) {
      markNoticeDecided(deps, {
        sessionId: args.sessionId,
        runId: args.runId,
        kind: 'finalize_review_disputed',
        choice: args.ruling,
      });
    }
    return result;
  } finally {
    continuing.delete(args.runId);
  }
}

const continuing = new Set<string>();

async function runContinuation(
  deps: ApplyDisputeRulingDeps,
  args: ApplyDisputeRulingArgs,
  session: SessionRow,
  findings: ReturnType<typeof readDisputedFindings>,
  card: KanbanCardRow | undefined,
  project: Project | null,
): Promise<ApplyDisputeRulingResult> {
  const by: RulingBy = args.callerSessionId ? 'manager' : 'person';
  if (args.ruling === 'reviewer') {
    try {
      // Waits until the session took the message, not until the turn ends.
      await kickoffSeededTurn({
        handleChat: (_ws, msg) =>
          deps.dispatchChat({
            ...msg,
            ...(by === 'manager'
              ? {
                  _epicManagerRuling: true,
                  _desktopTurnSource: {
                    kind: 'epic-manager',
                    actingForUserId: card?.epic_id
                      ? epicAutomationStartedBy(deps.stmts, {
                          epicId: card.epic_id,
                          phaseId: card.phase_id,
                        })
                      : null,
                    ref: card?.epic_id ?? null,
                  },
                }
              : {
                  _desktopTurnSource: {
                    kind: 'finalize-automation',
                    actingForUserId: args.userId ?? session.owner_user_id ?? null,
                    ref: args.runId,
                  },
                }),
          }),
        agentId: session.agent_id,
        sessionId: session.id,
        content: buildReviewerRulingMessage(findings, args.note, by),
        onBackgroundError: (err) =>
          console.warn(
            `[finalize] ruling turn failed session=${session.id}: ${(err as Error).message}`,
          ),
      });
    } catch (err) {
      return fail(
        500,
        'dispatch_failed',
        `Ruling saved, but the worker turn could not start: ${(err as Error).message}. Send the same ruling again to retry.`,
      );
    }
    markDisputeRulingCompleted(deps.db, args.runId);
    return {
      status: 200,
      body: { ok: true, ruling: 'reviewer', action: 'worker_turn', finalize_run_id: null },
    };
  }

  let started: StartFinalizeRunBackgroundResult;
  try {
    started = await deps.startFinalize({
      project: project as Project,
      card: card as KanbanCardRow,
      session,
      triggeredByUserId: args.userId ?? session.owner_user_id ?? 'automation',
    });
  } catch (err) {
    started = { ok: false, error: 'finalize_start_failed', message: (err as Error).message };
  }
  if (!started.ok) {
    return fail(
      409,
      started.error,
      `Ruling saved, but Finalize did not start: ${started.message ?? started.error}. Send the same ruling again to retry.`,
    );
  }
  markDisputeRulingCompleted(deps.db, args.runId);
  try {
    postNotice(deps, session.id, buildAgentRulingNotice(findings, args.note, by), {
      runId: args.runId,
      ruling: 'agent',
    });
  } catch {
    // The notice is for people reading the timeline; the ruling still applies.
  }
  return {
    status: 200,
    body: {
      ok: true,
      ruling: 'agent',
      action: 'finalize_started',
      // Empty when the run starts on a machine and its row is not written yet.
      finalize_run_id: started.runId || null,
    },
  };
}
