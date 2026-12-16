import type { Stmts } from './types.js';

/** What a Hub start of a Local chat's forward card answered. */
export interface HeldForwardStart {
  sessionId: string;
  agentId: string;
  projectId: string;
  name: string;
  mode: string;
}

export type LocalForwardHold =
  /**
   * Held for the Hub: record the session the Hub started. There is no
   * release: no answer to a start request proves the Hub started nothing.
   */
  | { kind: 'held'; record: (started: HeldForwardStart) => void }
  /** The card already started a session (here, or on the Hub through an earlier hold). */
  | { kind: 'started'; started: HeldForwardStart }
  /** A start of the card on this computer is in flight. */
  | { kind: 'busy' };

/**
 * The request hash of a dispatch key this computer holds for a Hub start.
 * Local dispatch reads it as "the Hub owns this card" (see
 * `dispatchProjectSession`), and the stale-claim prune keeps it, since only the
 * Hub can say whether the start happened.
 */
export const HUB_FORWARD_HASH = 'hub-forward';

type HoldStmts = Pick<
  Stmts,
  | 'getSession'
  | 'pruneSessionDispatchKeys'
  | 'claimSessionDispatchKey'
  | 'getSessionDispatchKey'
  | 'completeSessionDispatchKey'
>;

interface DispatchKeyRecord {
  request_hash: string;
  session_id: string | null;
  agent_id: string | null;
  project_id: string | null;
  name: string | null;
  mode: string | null;
}

/** Tell this computer's clients the card started, as a local start would. */
export type HeldForwardPublish = (
  ownerUserId: string,
  dispatchKey: string,
  started: HeldForwardStart,
) => void;

/**
 * A Local chat's forward card picked for the Hub: hand its dispatch key to the
 * Hub for good. This computer claims the key and never releases it, because
 * no answer to a start request (a refusal, a timeout, a lost reply) proves the
 * Hub started nothing: it may have committed the session first. The chat's
 * Auto start countdown and a This computer press read the same key, so
 * neither can start the card here once it went to the Hub. Every later Hub
 * attempt for the card resumes the hold, and the Hub's own idempotency key
 * answers it with the session it started; that session is then recorded.
 * Null when the chat has no owner (nothing here starts its cards on its own
 * then).
 */
export function holdLocalForward(
  stmts: HoldStmts,
  chatSessionId: string,
  dispatchKey: string,
  publish?: HeldForwardPublish,
): LocalForwardHold | null {
  const chat = stmts.getSession.get(chatSessionId) as { owner_user_id?: string | null } | undefined;
  const owner = chat?.owner_user_id;
  if (!owner) return null;
  stmts.pruneSessionDispatchKeys.run();
  const claimed =
    stmts.claimSessionDispatchKey.run(owner, dispatchKey, HUB_FORWARD_HASH).changes > 0;
  if (!claimed) {
    const prior = stmts.getSessionDispatchKey.get(owner, dispatchKey) as
      | DispatchKeyRecord
      | undefined;
    if (prior?.session_id) {
      return {
        kind: 'started',
        started: {
          sessionId: prior.session_id,
          agentId: prior.agent_id ?? '',
          projectId: prior.project_id ?? '',
          name: prior.name ?? '',
          mode: prior.mode ?? 'manual',
        },
      };
    }
    // A key already handed to the Hub: this attempt resumes it.
    if (prior?.request_hash !== HUB_FORWARD_HASH) return { kind: 'busy' };
  }
  return {
    kind: 'held',
    record: (started) => {
      const prior = stmts.getSessionDispatchKey.get(owner, dispatchKey) as
        | DispatchKeyRecord
        | undefined;
      // The first session recorded for the card stays its session.
      if (prior?.session_id) return;
      stmts.completeSessionDispatchKey.run(
        started.sessionId,
        started.agentId,
        started.projectId,
        started.name,
        JSON.stringify([]),
        started.mode,
        owner,
        dispatchKey,
      );
      publish?.(owner, dispatchKey, started);
    },
  };
}
