/**
 * Turn-end verification note for worktree sessions.
 *
 * After a turn that changed code, compute the verification gate and post it
 * to the session timeline as a system message, once per distinct outcome so
 * an unchanged gate does not repeat every turn. A skip (no preview, no
 * feature map, no feature touched) gets the same visible note.
 *
 * When the gate says the change is unverified or failed, the next turn's
 * content leads with a reminder ({@link pendingVerificationNotice}). Resumed
 * CLI sessions never see timeline system rows, so this is how the agent is
 * sent back to fix and re-verify before it commits.
 *
 * Both are off unless `config.sessionVerifyGate` is true: the QA agent
 * validates shipped work. The verify op and the evidence store still work.
 */
import { v4 as uuidv4 } from 'uuid';
import config from './config.js';
import { getSessionOwner } from './session-ownership.js';
import type { BroadcastFn, MessageRow, SessionRow, Stmts } from './types.js';
import {
  getSessionVerificationGate,
  type VerificationDeps,
  type VerificationGate,
} from './verification-evidence.js';

export const VERIFICATION_NOTE_KIND = 'verification_gate';

export interface VerificationTurnNoteDeps extends VerificationDeps {
  broadcast: BroadcastFn;
  addMessage: Stmts['addMessage'];
  getMessageById: Stmts['getMessageById'];
}

const lastNoteKey = new Map<string, string>();
const pendingGate = new Map<string, VerificationGate>();

export function __resetVerificationTurnNotesForTests(): void {
  lastNoteKey.clear();
  pendingGate.clear();
}

function gateKey(gate: VerificationGate): string {
  const states = gate.features.map((f) => `${f.featureId}=${f.state}`).join(',');
  return `${gate.status}|${gate.skipReason ?? ''}|${states}`;
}

/**
 * Compute the gate and post it when it changed. Returns the gate (or null when
 * the session made no code change, which posts nothing). Never throws.
 */
export async function noteVerificationGateAtTurnEnd(
  sessionId: string,
  deps: VerificationTurnNoteDeps,
): Promise<VerificationGate | null> {
  if (!config.sessionVerifyGate) return null;
  try {
    const session = deps.stmts.getSession.get(sessionId) as SessionRow | undefined;
    if (!session?.code_changed_at) return null;
    const gate = await getSessionVerificationGate(deps, sessionId);
    if (!gate) return null;
    if (gate.status === 'failed' || gate.status === 'needs_verification') {
      pendingGate.set(sessionId, gate);
    } else {
      pendingGate.delete(sessionId);
    }
    const key = gateKey(gate);
    if (lastNoteKey.get(sessionId) === key) return gate;
    lastNoteKey.set(sessionId, key);
    postNote(sessionId, gate, deps);
    return gate;
  } catch (err) {
    console.warn('[verification] turn-end gate failed:', (err as Error).message);
    return null;
  }
}

function postNote(sessionId: string, gate: VerificationGate, deps: VerificationTurnNoteDeps): void {
  const msgId = uuidv4();
  const metadata = JSON.stringify({
    kind: VERIFICATION_NOTE_KIND,
    status: gate.status,
    skipReason: gate.skipReason,
    headSha: gate.headSha,
    features: gate.features.map((f) => ({ id: f.featureId, name: f.featureName, state: f.state })),
  });
  deps.addMessage.run(
    msgId,
    sessionId,
    'system',
    gate.message,
    null,
    null,
    null,
    metadata,
    null,
    null,
    null,
  );
  const message = (deps.getMessageById.get(msgId) as MessageRow | undefined) ?? {
    id: msgId,
    session_id: sessionId,
    role: 'system' as const,
    content: gate.message,
    engine: null,
    model: null,
    attachments: null,
    metadata,
    created_at: new Date().toISOString(),
  };
  deps.broadcast({
    type: 'message_added',
    sessionId,
    ownerUserId: getSessionOwner(sessionId),
    message,
  });
}

/**
 * Reminder to lead the next turn with, while the last gate is unverified or
 * failed. The gate is computed again first: between turns Finalize may have
 * shipped the commit, or evidence may have been recorded, and a reminder
 * about either sends the agent back to the preview for nothing.
 */
export async function pendingVerificationNotice(
  sessionId: string,
  deps: VerificationDeps,
): Promise<string | null> {
  if (!config.sessionVerifyGate) return null;
  if (!pendingGate.has(sessionId)) return null;
  let gate: VerificationGate | null;
  try {
    gate = await getSessionVerificationGate(deps, sessionId);
  } catch (err) {
    console.warn('[verification] turn-start gate failed:', (err as Error).message);
    gate = null;
  }
  if (!gate || (gate.status !== 'failed' && gate.status !== 'needs_verification')) {
    pendingGate.delete(sessionId);
    return null;
  }
  pendingGate.set(sessionId, gate);
  return `[Agent Hub] ${gate.message} Check with {"tool":"preview","op":"verify_status"}.`;
}
