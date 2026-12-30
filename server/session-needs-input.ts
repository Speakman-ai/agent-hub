/**
 * "Needs your input": the one session state for every way a session can stop
 * and wait on a human. Sources:
 *
 *   - question:        an unanswered `agenthub:ask` picker, or a Session forward
 *                      card nobody has launched yet
 *   - credential:      an unsubmitted `agenthub:credential-request` card
 *   - approval:        a turn parked on an approval request
 *   - sign_in:         a turn parked on a browser `request_login` hand-off, or
 *                      on the Connect your Chrome card (chrome `connect`)
 *   - review_disputed: Finalize stopped because the reviewer or QA upheld a finding
 *                      the agent disputed (unless a running epic's manager
 *                      handles it)
 *   - review_not_converging: Finalize stopped because review kept blocking on the
 *                      same file after a sweep round, also inside an epic
 *   - acceptance_cases: a build turn is held until a person decides about the
 *                      acceptance cases (`session-case-approval.ts`)
 *
 * Approvals and sign-ins pause a live turn, so they count while the CLI is
 * running. The rest only exist once the turn has ended: while a turn runs the
 * session is working, not waiting.
 *
 * Clients learn about changes through `session_needs_input` broadcasts, sent
 * by {@link noteBroadcastForNeedsInput} whenever an event that can change the
 * answer passes through the WebSocket broadcast.
 */
import type { BroadcastFn, MessageRow, Stmts } from './types.js';
import { pendingStuckReview } from './finalize/stuck-review.js';
import {
  isAwaitingUserReply,
  findCredentialRequestIds,
  latestTurnAssistantRows,
  messageMayHoldForward,
} from '../shared/utils/userInputRequest.js';
import {
  sessionForwardDispatchKey,
  sessionForwardDispatchKeyPrefix,
} from '../shared/utils/sessionForwardDispatchKey.js';
import { extractForwardBlocks } from '../shared/utils/extractForwardBlocks.js';
import { hasPendingApprovalForSession, pendingApprovalIdForSession } from './approval-requests.js';
import { getPendingBrowserLogin } from './browser-login-handoff.js';
import { getPendingChromeConnect } from './chrome-extension/chrome-connect-handoff.js';
import { runningEpicManagerForWorker } from './epic-worker-manager.js';
import { sessionCaseGate, sessionCaseWait } from './session-case-wait.js';
import type { NeedsInputKind } from '../shared/utils/sessionState.js';

export type { NeedsInputKind };

export const SESSION_NEEDS_INPUT_EVENT = 'session_needs_input';

/** Enough tail to find the latest user/assistant turn past trailing system rows. */
const RECENT_MESSAGE_WINDOW = 25;

function recentMessages(stmts: Stmts, sessionId: string): MessageRow[] {
  const rows = stmts.getMessagesPageLatest.all(sessionId, RECENT_MESSAGE_WINDOW) as MessageRow[];
  return rows.slice().reverse();
}

function latestAssistant(messages: readonly MessageRow[]): MessageRow | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'assistant') return messages[i];
  }
  return null;
}

const FORWARD_ID_RE = /"forwardId"\s*:\s*"((?:[^"\\]|\\.)*)"/;

/** A forward event's card id. Long payloads can be clamped into invalid JSON. */
export function forwardIdOfPayload(payload: unknown): string {
  if (typeof payload !== 'string') return '';
  try {
    const id = (JSON.parse(payload) as { forwardId?: unknown })?.forwardId;
    if (typeof id === 'string') return id;
  } catch {
    // fall through to the regex for a clamped payload
  }
  const match = FORWARD_ID_RE.exec(payload);
  if (!match) return '';
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return '';
  }
}

function isRefusedPayload(payload: unknown): boolean {
  if (typeof payload !== 'string' || !payload.includes('"refusedReason"')) return false;
  try {
    return Boolean((JSON.parse(payload) as { refusedReason?: unknown })?.refusedReason);
  } catch {
    return false;
  }
}

/**
 * Dispatch keys of the forward cards a message shows, numbered the way the
 * clients number them: occurrence counts repeats of one forward id. Events are
 * the source; a row whose fences stayed in the text falls back to those.
 * Cards refused when they were posted have nothing to press and are left out.
 */
function forwardCardKeys(stmts: Stmts, sessionId: string, message: MessageRow): string[] {
  const rows = stmts.getMessageSessionForwardEvents.all(message.id) as Array<{ payload?: unknown }>;
  let cards = rows.map((row) => ({
    forwardId: forwardIdOfPayload(row.payload),
    refused: isRefusedPayload(row.payload),
  }));
  if (cards.length === 0)
    cards = extractForwardBlocks(message.content).forwards.map((f) => ({
      forwardId: f.forwardId,
      refused: false,
    }));
  const seen = new Map<string, number>();
  return cards.flatMap(({ forwardId, refused }) => {
    const occurrence = seen.get(forwardId) ?? 0;
    seen.set(forwardId, occurrence + 1);
    if (refused) return [];
    return [
      sessionForwardDispatchKey({ sessionId, messageId: message.id, forwardId, occurrence }) ?? '',
    ];
  });
}

/**
 * True when the turn's only open requests are Session forward cards and every
 * one of them has started its session. A launched card needs nothing more
 * from the human; one still waiting on a press keeps the session in needs
 * input.
 */
function onlyLaunchedForwardsPending(
  stmts: Stmts,
  sessionId: string,
  messages: readonly MessageRow[],
): boolean {
  const holders = latestTurnAssistantRows(messages).filter(
    (row) => row.id && messageMayHoldForward(row),
  );
  if (holders.length === 0) return false;
  if (isAwaitingUserReply(messages, { ignoreKinds: ['forward'] })) return false;
  return holders.every((row) => {
    const cards = forwardCardKeys(stmts, sessionId, row);
    if (cards.length === 0) return false;
    const prefix = sessionForwardDispatchKeyPrefix(sessionId, row.id);
    const launched = new Set(
      (stmts.listLaunchedSessionForwardKeys.all(prefix, prefix) as Array<{ idem_key: string }>).map(
        (key) => key.idem_key,
      ),
    );
    return cards.every((key) => key !== '' && launched.has(key));
  });
}

/** What the session is waiting on the human for, or null. Best-effort: errors read as null. */
export function computeSessionNeedsInput(stmts: Stmts, sessionId: string): NeedsInputKind | null {
  try {
    if (getPendingBrowserLogin(sessionId) || getPendingChromeConnect(sessionId)) return 'sign_in';
    if (hasPendingApprovalForSession(sessionId)) return 'approval';
    if (stmts.getActiveTask.get(sessionId)) return null;

    if (sessionCaseWait(stmts, sessionId) === 'person') return 'acceptance_cases';

    const messages = recentMessages(stmts, sessionId);
    if (isAwaitingUserReply(messages)) {
      const last = latestAssistant(messages);
      if (findCredentialRequestIds(last?.content).length > 0) return 'credential';
      if (!onlyLaunchedForwardsPending(stmts, sessionId, messages)) return 'question';
    }

    const run = stmts.getLatestFinalizeRunForSession.get(sessionId) as
      | { id?: string; status?: string; failure_reason?: string | null }
      | undefined;
    // A running epic's manager rules on its workers' disputes first and asks
    // the person in its own chat when it cannot. It has no ruling for QA. Once
    // ruled, the run waits for the agent, not for a person.
    if (
      run?.status === 'disputed' &&
      (run.failure_reason === 'qa_disputed' ||
        (!runningEpicManagerForWorker(stmts, sessionId) &&
          !stmts.getFinalizeDisputeRulingForRun?.get(run.id)))
    ) {
      return 'review_disputed';
    }
    if (pendingStuckReview(stmts, sessionId)) return 'review_not_converging';
    return null;
  } catch {
    return null;
  }
}

/**
 * Identity of the *specific* request a session is waiting on, so a later
 * request of the same kind is a different thing: the approval or sign-in
 * request id, the assistant message that asked the question or credential,
 * or the disputed Finalize run. Null when the source can't be read.
 */
export function needsInputGeneration(
  stmts: Stmts,
  sessionId: string,
  kind: NeedsInputKind,
): string | null {
  try {
    switch (kind) {
      case 'sign_in':
        return (
          getPendingBrowserLogin(sessionId)?.requestId ??
          getPendingChromeConnect(sessionId)?.requestId ??
          null
        );
      case 'approval':
        return pendingApprovalIdForSession(sessionId);
      case 'question':
      case 'credential':
        return latestAssistant(recentMessages(stmts, sessionId))?.id ?? null;
      case 'acceptance_cases': {
        const gate = sessionCaseGate(stmts, sessionId);
        return gate ? `${gate.held_message_id}:${gate.asked}:${gate.failures}` : null;
      }
      case 'review_not_converging':
      case 'review_disputed': {
        const run = stmts.getLatestFinalizeRunForSession.get(sessionId) as
          | { id?: string }
          | undefined;
        return run?.id ?? null;
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/**
 * Events after which a session's needs-input answer can change. `done` and the
 * user-message path both emit `awaiting_input`, so turn boundaries are covered
 * through it.
 */
const TRIGGER_EVENTS = new Set([
  'awaiting_input',
  'approval_requested',
  'approval_resolved',
  'browser_login_requested',
  'browser_login_resolved',
  'chrome_connect_requested',
  'chrome_connect_resolved',
  'finalize_run_created',
  'finalize_run_completed',
]);

const lastSent = new Map<string, NeedsInputKind | null>();
const LAST_SENT_CAP = 5_000;

function sessionIdOf(data: Record<string, unknown>): string | null {
  const id = data.sessionId ?? data.session_id;
  return typeof id === 'string' && id ? id : null;
}

/**
 * Broadcast tap. Recomputes needs-input for the event's session after the
 * current task (so the state that produced the event has settled) and
 * broadcasts `session_needs_input` when the answer changed.
 */
export function noteBroadcastForNeedsInput(
  data: Record<string, unknown>,
  deps: { stmts: Stmts | null | undefined; broadcast: BroadcastFn },
): void {
  if (!data || typeof data.type !== 'string' || !TRIGGER_EVENTS.has(data.type)) return;
  const sessionId = sessionIdOf(data);
  const stmts = deps.stmts;
  if (!sessionId || !stmts) return;
  queueMicrotask(() => publishSessionNeedsInput(sessionId, stmts, deps.broadcast));
}

/** Recompute and broadcast when changed. Exported for tests and direct callers. */
export function publishSessionNeedsInput(
  sessionId: string,
  stmts: Stmts,
  broadcast: BroadcastFn,
): NeedsInputKind | null {
  // Stamped before computing: clients keep a live value over any session
  // payload computed earlier, and let a later payload replace it.
  const at = Date.now();
  const kind = computeSessionNeedsInput(stmts, sessionId);
  if (lastSent.has(sessionId) && lastSent.get(sessionId) === kind) return kind;
  if (lastSent.size >= LAST_SENT_CAP) lastSent.clear();
  lastSent.set(sessionId, kind);
  const session = stmts.getSession.get(sessionId) as
    | { agent_id?: string; owner_user_id?: string | null; name?: string | null }
    | undefined;
  try {
    broadcast({
      type: SESSION_NEEDS_INPUT_EVENT,
      sessionId,
      agentId: session?.agent_id ?? null,
      ownerUserId: session?.owner_user_id ?? null,
      sessionName: session?.name ?? null,
      needsInput: kind,
      at,
    });
  } catch {
    // best-effort live update; the session payload re-resolves on read.
  }
  return kind;
}

export const SESSION_NEEDS_INPUT_SNAPSHOT_EVENT = 'session-needs-input-snapshot';

/**
 * Connect-time snapshot: the current answer for every recently touched live
 * session, null included. Clients replace their live map with it, so a
 * request raised or cleared while the socket was down is reconciled instead
 * of a stale entry winning. Lenient: a DB failure yields an empty list.
 */
export function buildNeedsInputSnapshot(
  stmts: Stmts,
): Array<{ sessionId: string; needsInput: NeedsInputKind | null; at: number }> {
  try {
    const sessions = stmts.getRecentLiveSessions.all() as Array<{ id: string }>;
    return sessions.map((s) => {
      const at = Date.now();
      return { sessionId: s.id, needsInput: computeSessionNeedsInput(stmts, s.id), at };
    });
  } catch {
    return [];
  }
}

export function __resetNeedsInputForTests(): void {
  lastSent.clear();
}
