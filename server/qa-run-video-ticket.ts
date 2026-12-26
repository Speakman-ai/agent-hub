/**
 * A video element cannot send an Authorization header, so the part URLs of a
 * QA run video carry a ticket. It names the user it was made for and one run,
 * is only accepted for reading that run's files, and every request still goes
 * through the access checks as that user.
 *
 * Signed with a key of its own, so it can never pass for a login token.
 *
 * A device paired with a desktop app has no login. Its ticket names no user and
 * is signed with the pairing token's hash, so a new pairing token ends it.
 */
import { signJwt, verifyJwt, type JwtPayload } from './jwt.js';

export const QA_VIDEO_TICKET_TTL_MS = 12 * 60 * 60_000;

const PART_PATH_RE = /^\/api\/projects\/[^/]+\/qa\/runs\/([^/]+)\/video\/parts\/\d+\/?$/;

const keyOf = (jwtSecret: string) => `qa-run-video:${jwtSecret}`;

export function mintQaVideoTicket(
  jwtSecret: string,
  user: { id: string; username: string; credentialVersion: number },
  runId: string,
): string {
  return signJwt(user.username, keyOf(jwtSecret), {
    expiresInSec: QA_VIDEO_TICKET_TTL_MS / 1000,
    claims: { uid: user.id, credentialVersion: user.credentialVersion, runId },
  });
}

/** For a paired device: passes the pairing gate for one run's files, like the pairing token does. */
export function mintPairedQaVideoTicket(pairingTokenHash: string, runId: string): string {
  return signJwt('paired-device', keyOf(pairingTokenHash), {
    expiresInSec: QA_VIDEO_TICKET_TTL_MS / 1000,
    claims: { runId },
  });
}

/** The user a request for a video file may act as, or null without a valid ticket for it. */
export function readQaVideoTicket(
  jwtSecret: string,
  req: { method: string; path: string; query: Record<string, unknown> },
): JwtPayload | null {
  if (req.method !== 'GET' && req.method !== 'HEAD') return null;
  const runId = PART_PATH_RE.exec(req.path)?.[1];
  const { ticket } = req.query;
  if (!runId || typeof ticket !== 'string') return null;
  const verified = verifyJwt(ticket, keyOf(jwtSecret));
  return verified.ok && verified.payload?.runId === decodeURIComponent(runId)
    ? verified.payload
    : null;
}
