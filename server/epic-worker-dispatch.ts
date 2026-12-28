/**
 * The seam between a manager's forward card and the worker it starts.
 *
 * A forward card an epic manager posts carries the kanban card it is for.
 * The card id is read from the manager's own message (via the card's dispatch
 * key), never from the request body, so whoever presses the card (a client
 * or the Auto start countdown) starts the worker for the card the manager
 * named. `server/index.ts` installs `spawnEpicWorkerForCard` as the starter;
 * the indirection keeps the dispatch route free of the autonomous module.
 */
import type {
  KanbanCardRow,
  KanbanEpicRow,
  MessageRow,
  Project,
  SessionRow,
  Stmts,
} from './types.js';
import { parseSessionForwardDispatchKey } from '../shared/utils/sessionForwardDispatchKey.js';
import { forwardCardsForMessage, type ForwardCard } from './orchestrate-auto-start.js';
import type { SpawnEpicWorkerArgs, SpawnEpicWorkerResult } from './autonomous.js';

export type EpicWorkerStarter = (args: SpawnEpicWorkerArgs) => SpawnEpicWorkerResult;

let starter: EpicWorkerStarter | null = null;

export function setEpicWorkerStarter(fn: EpicWorkerStarter | null): void {
  starter = fn;
}

export function getEpicWorkerStarter(): EpicWorkerStarter | null {
  return starter;
}

/** Why an epic card could not start a worker now (`epicCardReadinessRefusal`). */
export type EpicCardReadiness = (args: {
  project: Project;
  epic: KanbanEpicRow;
  card: KanbanCardRow;
}) => { code: string; error: string } | null;

let readiness: EpicCardReadiness | null = null;

export function setEpicCardReadiness(fn: EpicCardReadiness | null): void {
  readiness = fn;
}

export function epicCardUnready(
  args: Parameters<EpicCardReadiness>[0],
): ReturnType<EpicCardReadiness> {
  return readiness?.(args) ?? null;
}

export type EpicForwardResolution =
  /** The caller is not an epic manager: an ordinary dispatch. */
  | { kind: 'none' }
  /** An epic manager asked for something that is not a valid card forward. */
  | { kind: 'invalid'; error: string }
  | { kind: 'card'; epic: KanbanEpicRow; card: KanbanCardRow };

/**
 * What a dispatch from this calling session is. A session that manages no
 * epic gets an ordinary dispatch. An epic manager may only
 * start workers for cards on its own epic, through its own forward cards;
 * anything else it asks for is refused rather than started as an untracked
 * session outside the epic's pause, hold, cap, and Finalize rules.
 */
/** What the press sent, used to find its card when the key does not match exactly. */
export interface EpicForwardRequest {
  agentId?: string | null;
  prompt?: string | null;
}

/** The forwardId part of a forward card's dispatch key, or null. */
function forwardIdOfKey(key: string): string | null {
  const parts = key.split(':');
  return parts.length >= 5 ? parts[parts.length - 2] || null : null;
}

/**
 * The manager's card a press is for. The exact dispatch key wins. A client
 * that numbers the card differently from the server (another occurrence, an
 * older bundle) still names the right message, so the card is then found in
 * that message by its forwardId, else by the agent and prompt it sends. Either
 * fallback must match exactly one card, so a press never picks between two.
 */
function findPressedCard(
  cards: ForwardCard[],
  dispatchKey: string,
  request: EpicForwardRequest | undefined,
): ForwardCard | undefined {
  const exact = cards.find((card) => card.dispatchKey === dispatchKey);
  if (exact) return exact;
  const only = (matches: ForwardCard[]) => (matches.length === 1 ? matches[0] : undefined);
  const forwardId = forwardIdOfKey(dispatchKey);
  const byId = forwardId
    ? only(cards.filter((card) => card.forward.forwardId === forwardId))
    : undefined;
  if (byId) return byId;
  const prompt = request?.prompt?.trim();
  if (!prompt) return undefined;
  return only(
    cards.filter(
      (card) =>
        card.forward.prompt.trim() === prompt &&
        (!request?.agentId || card.forward.agentId === request.agentId),
    ),
  );
}

export type EpicForwardStmts = Pick<Stmts, 'getEpicByManagerSession' | 'getKanbanCard'>;

/**
 * The epic card a forward from this session names. `none` when the session
 * manages no epic; `invalid` when it does and the card id is missing or names
 * a card that is not on that epic.
 */
export function epicForwardCard(
  stmts: EpicForwardStmts,
  callingSession: Pick<SessionRow, 'id'> | null | undefined,
  cardId: string | null | undefined,
): EpicForwardResolution {
  if (!callingSession?.id) return { kind: 'none' };
  // Optional: partial statement sets (route tests) have no epic managers.
  const epic = stmts.getEpicByManagerSession?.get(callingSession.id) as KanbanEpicRow | undefined;
  if (!epic) return { kind: 'none' };
  if (!cardId) {
    return { kind: 'invalid', error: 'The forward card names no kanban card (cardId)' };
  }
  const card = stmts.getKanbanCard.get(cardId) as KanbanCardRow | undefined;
  if (!card || card.epic_id !== epic.id) {
    return { kind: 'invalid', error: `Card ${cardId} is not on epic "${epic.name}"` };
  }
  return { kind: 'card', epic, card };
}

export function resolveEpicForwardTarget(
  stmts: EpicForwardStmts & Pick<Stmts, 'getMessageById' | 'getMessageSessionForwardEvents'>,
  callingSession: Pick<SessionRow, 'id'> | null | undefined,
  dispatchKey: string | null | undefined,
  request?: EpicForwardRequest,
): EpicForwardResolution {
  if (!callingSession?.id) return { kind: 'none' };
  // Optional: partial statement sets (route tests) have no epic managers.
  const epic = stmts.getEpicByManagerSession?.get(callingSession.id) as KanbanEpicRow | undefined;
  if (!epic) return { kind: 'none' };
  const invalid = (error: string): EpicForwardResolution => ({ kind: 'invalid', error });
  const parsed = parseSessionForwardDispatchKey(dispatchKey);
  if (!dispatchKey || !parsed || parsed.sessionId !== callingSession.id) {
    return invalid('An epic manager starts workers only from its own forward cards');
  }
  const message = stmts.getMessageById.get(parsed.messageId) as MessageRow | undefined;
  if (!message || message.session_id !== callingSession.id) {
    return invalid('The forward card is not in this epic manager chat');
  }
  const cards = forwardCardsForMessage(stmts, callingSession.id, message);
  const forward = findPressedCard(cards, dispatchKey, request);
  if (!forward) {
    console.warn(
      `[epic-dispatch] no forward card in message ${message.id} matches key ${dispatchKey}; ` +
        `candidates: ${cards.map((card) => card.dispatchKey).join(', ') || 'none'}`,
    );
    return invalid(
      cards.length === 0
        ? 'The epic manager message has no saved forward card'
        : 'The pressed forward card does not match any card the epic manager posted in that message',
    );
  }
  return epicForwardCard(stmts, callingSession, forward.forward.cardId);
}
