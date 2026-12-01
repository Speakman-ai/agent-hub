import { getSessionOwner } from './session-ownership.js';
import { getUserOnePasswordAuth } from './users-store.js';

/**
 * True when the session's owner has a stored 1Password Service Account token,
 * i.e. when the spawn will carry OP_SERVICE_ACCOUNT_TOKEN. Resolved from the
 * owner's row, the same identity `resolveSessionCliSpawnEnv` uses, never from
 * process.env: the host env var is stripped from every spawn.
 */
export function sessionOwnerHasOnePassword(sessionId: string | null | undefined): boolean {
  if (!sessionId) return false;
  try {
    const owner = getSessionOwner(sessionId);
    if (!owner) return false;
    return !!getUserOnePasswordAuth(owner)?.apiKey;
  } catch {
    return false;
  }
}
