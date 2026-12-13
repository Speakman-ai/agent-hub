/**
 * Lets an epic manager session send a message into one of its worker
 * sessions, so it can tell a stalled worker to continue or correct its course
 * instead of only reading the worker's transcript.
 *
 * The message becomes a normal turn in the worker. A busy worker queues it
 * like any other message and runs it when its current turn ends.
 */
import type { KanbanEpicRow, SessionRow, Stmts } from './types.js';
import { epicManagerForWorker } from './epic-worker-manager.js';
import { epicManagerActingFor } from './desktop-runner/turn-policy.js';

export const EPIC_MANAGER_MESSAGE_LIMIT = 20_000;

export interface EpicManagerMessageDeps {
  stmts: Stmts;
  dispatchChat: (msg: Record<string, unknown>) => Promise<void> | void;
}

export interface EpicManagerMessageArgs {
  workerSessionId: string;
  /** The session making the call (`X-Agent-Hub-Session-Id`). */
  callerSessionId: string;
  content: string;
}

export type EpicManagerMessageResult =
  | { status: 200; body: { ok: true; sessionId: string; epicId: string } }
  | { status: 400 | 403 | 404 | 409 | 500; body: { error: string; message: string } };

function fail(
  status: 400 | 403 | 404 | 409 | 500,
  error: string,
  message: string,
): EpicManagerMessageResult {
  return { status, body: { error, message } };
}

/** The worker's turn text: who sent it, then the manager's words. */
export function formatEpicManagerMessage(
  epic: Pick<KanbanEpicRow, 'name'>,
  content: string,
): string {
  return `**Message from the epic manager** (epic "${epic.name}"):\n\n${content.trim()}`;
}

export async function sendEpicManagerMessage(
  deps: EpicManagerMessageDeps,
  args: EpicManagerMessageArgs,
): Promise<EpicManagerMessageResult> {
  const content = args.content.trim();
  if (!content) return fail(400, 'empty_message', 'The message is empty.');
  const worker = deps.stmts.getSession.get(args.workerSessionId) as SessionRow | undefined;
  if (!worker || worker.deleted_at) return fail(404, 'not_found', 'Session not found.');
  const managed = epicManagerForWorker(deps.stmts, args.workerSessionId);
  if (!managed || managed.manager.id !== args.callerSessionId) {
    return fail(
      403,
      'not_epic_manager',
      "Only the manager session of the worker's epic can send it a message.",
    );
  }
  const accepted = await new Promise<{ ok: true } | { ok: false; error: unknown }>((resolve) => {
    let settled = false;
    const settle = (r: { ok: true } | { ok: false; error: unknown }) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    try {
      // The chat promise lasts the whole worker turn; answer as soon as the
      // message is stored or queued, or once handleChat drops it.
      void Promise.resolve(
        deps.dispatchChat({
          type: 'chat',
          agentId: worker.agent_id,
          sessionId: worker.id,
          content: formatEpicManagerMessage(managed.epic, content),
          _epicManagerMessage: true,
          _desktopTurnSource: {
            kind: 'epic-manager',
            actingForUserId: epicManagerActingFor(deps.stmts, managed.epic.id),
            ref: managed.epic.id,
          },
          _onUserMessagePersisted: (ok: boolean) =>
            settle(ok ? { ok: true } : { ok: false, error: null }),
        }),
      ).then(
        () => settle({ ok: false, error: null }),
        (err: unknown) => settle({ ok: false, error: err }),
      );
    } catch (err) {
      settle({ ok: false, error: err });
    }
  });
  if (!accepted.ok) {
    if (accepted.error) {
      const why = accepted.error instanceof Error ? accepted.error.message : String(accepted.error);
      return fail(500, 'dispatch_failed', `The message could not be sent: ${why}`);
    }
    return fail(
      409,
      'not_accepted',
      'The worker did not accept the message (its machine is offline or full, the queue is full, or the project refused the turn). Nothing was sent or queued.',
    );
  }
  return { status: 200, body: { ok: true, sessionId: worker.id, epicId: managed.epic.id } };
}
