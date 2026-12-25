/**
 * What the two flows that draft QA cases from a session share: reading the
 * session's card and conversation, and opening the hidden QA session that does
 * the drafting. Used after a merge by `qa-session-runs.ts` and before one by
 * `finalize/qa-plan-source.ts`.
 */
import { getDb, getStmts } from './db.js';
import { resolveAgentSpawnEngineAndModel } from './effective-model.js';
import { abandonUnseededSession, kickoffSeededTurn } from './seeded-session-kickoff.js';
import { setSessionOwner } from './session-ownership.js';
import type { Agent, RouteDeps, SessionRow } from './types.js';

/** Long session texts are cut so the seed stays a reasonable size. */
export const MAX_SESSION_CONTEXT_CHARS = 4_000;

export function clipQaText(
  text: string | null | undefined,
  max = MAX_SESSION_CONTEXT_CHARS,
): string {
  const t = (text ?? '').trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max).trimEnd()}\n\n[truncated]`;
}

export interface QaSessionCard {
  id: string;
  shortId: number | null;
  title: string;
  description: string | null;
}

export interface QaSessionContext {
  session: Pick<SessionRow, 'id' | 'name'>;
  card: QaSessionCard | null;
  /** The first thing the user asked. */
  task: string | null;
  /** The agent's latest reply. */
  outcome: string | null;
}

/** The session's card and conversation. `cardId` wins over the session's own card. */
export function loadQaSessionContext(
  session: Pick<SessionRow, 'id' | 'name'>,
  cardId?: string | null,
): QaSessionContext {
  const db = getDb();
  const select = 'SELECT id, short_id AS shortId, title, description FROM kanban_cards';
  const card =
    (cardId && db.prepare(`${select} WHERE id = ?`).get(cardId)) ||
    db.prepare(`${select} WHERE session_id = ? LIMIT 1`).get(session.id);
  const message = (role: 'user' | 'assistant', order: 'ASC' | 'DESC') =>
    (
      db
        .prepare(
          `SELECT content FROM messages WHERE session_id = ? AND role = ?
            ORDER BY created_at ${order}, rowid ${order} LIMIT 1`,
        )
        .get(session.id, role) as { content: string } | undefined
    )?.content ?? null;
  return {
    session,
    card: (card as QaSessionCard | undefined) ?? null,
    task: message('user', 'ASC'),
    outcome: message('assistant', 'DESC'),
  };
}

/** `#12`, or the id of a card without a number. */
export function qaCardRef(card: Pick<QaSessionCard, 'id' | 'shortId'>): string {
  return card.shortId != null ? `#${card.shortId}` : card.id;
}

/**
 * Open the QA session that drafts cases and send its first message. It is
 * hidden like run sessions: its result is read elsewhere, not in the sidebar.
 * Rejects, leaving no session behind, when the turn is not accepted.
 */
export async function openQaDraftingSession(
  deps: Pick<RouteDeps, 'config'> & { handleChat: NonNullable<RouteDeps['handleChat']> },
  args: {
    sessionId: string;
    agent: Agent;
    title: string;
    content: string;
    ownerUserId: string | null;
    /** Called once the session row exists, before the turn is sent. */
    onCreated?: () => void;
    /** Checked right before the message is stored; false drops the turn. */
    acceptTurn?: () => boolean;
  },
): Promise<void> {
  const s = getStmts();
  const { sessionId, agent, ownerUserId } = args;
  try {
    const { engine, model } = resolveAgentSpawnEngineAndModel(deps.config, agent, ownerUserId);
    // QA sessions never get a worktree: they are read-only on code.
    s.createSession.run(
      sessionId,
      agent.id,
      `[QA plan] ${args.title}`.slice(0, 100),
      engine,
      model,
      0,
      0,
      1,
    );
    s.markSessionHidden.run(sessionId);
    setSessionOwner(sessionId, ownerUserId);
    s.updateSessionMode.run('qa', sessionId);
    args.onCreated?.();
    await kickoffSeededTurn({
      handleChat: deps.handleChat,
      agentId: agent.id,
      sessionId,
      content: args.content,
      ...(args.acceptTurn ? { acceptTurn: args.acceptTurn } : {}),
    });
  } catch (e) {
    abandonUnseededSession(s, sessionId);
    throw e;
  }
}
