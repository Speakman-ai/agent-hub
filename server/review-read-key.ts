/**
 * Read-only Hub keys for a reviewer turn.
 *
 * A guarded reviewer (`finalize/reviewer-read-access.ts`) has network access,
 * so it is started without the session's own key: that key can change anything
 * its owner can. It gets one of these instead, which only opens the review
 * material of one project, only for reading, and only while the turn runs.
 *
 * Keys live in this process's memory and nowhere else, so a restart ends them
 * together with the turn. `authMiddleware` applies the limits to every
 * request that presents one; the git host and the WebSocket never accept one.
 */
import { createHash, randomBytes } from 'crypto';

/** Starts with `ahub_` so whatever recognizes a Hub key by shape covers these too. */
const REVIEW_READ_KEY_PREFIX = 'ahub_review_';

export interface ReviewReadGrant {
  userId: string;
  projectId: string;
  expiresAt: number;
}

const grants = new Map<string, ReviewReadGrant>();

const hash = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

export function isReviewReadKey(token: string | null | undefined): token is string {
  return typeof token === 'string' && token.startsWith(REVIEW_READ_KEY_PREFIX);
}

/** Issue a key for one turn. The caller revokes it when the turn ends; `ttlMs` is the backstop. */
export function issueReviewReadKey(args: { userId: string; projectId: string; ttlMs: number }): {
  token: string;
  revoke: () => void;
} {
  const now = Date.now();
  for (const [id, grant] of grants) if (grant.expiresAt <= now) grants.delete(id);
  const token = `${REVIEW_READ_KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
  const id = hash(token);
  grants.set(id, {
    userId: args.userId,
    projectId: args.projectId,
    expiresAt: now + args.ttlMs,
  });
  return { token, revoke: () => void grants.delete(id) };
}

/** The live grant behind `token`, or null when it is unknown, revoked or expired. */
export function resolveReviewReadKey(token: string): ReviewReadGrant | null {
  const grant = grants.get(hash(token));
  return grant && grant.expiresAt > Date.now() ? grant : null;
}

/**
 * What a review may read, relative to `/api/projects/<id>/`. The turn reads
 * untrusted changes and can reach the network, so this lists what a review
 * needs. Settings, exports, secrets, logs and customer data stay out.
 */
const READABLE: readonly RegExp[] = [
  /^(?:board|wiki|wiki-files|reviews|features|rules|notes|skills)(?:\/.*)?$/,
  /^pulls(?:\/\d+(?:\/(?:intent|verification(?:\/.*)?))?)?$/,
  /^(?:rule-match|memory|default-skills)$/,
];

export function reviewReadKeyAllows(
  grant: ReviewReadGrant,
  method: string,
  pathname: string,
): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  const base = `/api/projects/${encodeURIComponent(grant.projectId)}/`;
  if (!pathname.startsWith(base)) return false;
  const rest = pathname.slice(base.length);
  if (rest.split('/').some((segment) => segment === '.' || segment === '..')) return false;
  return READABLE.some((re) => re.test(rest));
}
