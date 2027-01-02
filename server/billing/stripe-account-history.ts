/**
 * Which Stripe account a project had when, per mode. A row is added when an account is
 * connected and closed when it is disconnected or another one takes its place, in the same
 * transaction, whether or not Stripe is ever read in between. New keys of the same account
 * change nothing.
 *
 * Whether two figures are of one business is answered from here and from nothing else. What
 * happened before the first row of a project is not known.
 */
import { getOrgsDb } from '../orgs.js';
import type { ProjectKey } from '../preview/production-domains-store.js';
import type { StripeMode } from '../../shared/utils/billingConnection.js';

export interface AccountPeriod {
  id: number;
  accountId: string;
  connectedAt: number;
  /** Null while it is connected. */
  disconnectedAt: number | null;
}

const WHERE = 'org_id = @orgId AND project_id = @projectId AND mode = @mode';
const idsOf = ({ orgId, projectId }: ProjectKey, mode: StripeMode) => ({ orgId, projectId, mode });

/** Oldest first. */
export const listAccountPeriods = (key: ProjectKey, mode: StripeMode): AccountPeriod[] =>
  getOrgsDb()
    .prepare(
      `SELECT id, account_id AS accountId, connected_at AS connectedAt,
              disconnected_at AS disconnectedAt
         FROM stripe_account_history WHERE ${WHERE} ORDER BY id`,
    )
    .all(idsOf(key, mode)) as AccountPeriod[];

/** From now on the project has this account, or none. Call it where the connection changes. */
export function recordStripeAccount(
  key: ProjectKey,
  mode: StripeMode,
  accountId: string | null,
  at: number,
): void {
  const db = getOrgsDb();
  const last = listAccountPeriods(key, mode).at(-1);
  const open = last?.disconnectedAt === null ? last.accountId : null;
  if (open === accountId) return;
  db.prepare(
    `UPDATE stripe_account_history SET disconnected_at = @at
      WHERE ${WHERE} AND disconnected_at IS NULL`,
  ).run({ ...idsOf(key, mode), at });
  if (accountId === null) return;
  db.prepare(
    `INSERT INTO stripe_account_history (org_id, project_id, mode, account_id, connected_at)
     VALUES (@orgId, @projectId, @mode, @accountId, @at)`,
  ).run({ ...idsOf(key, mode), accountId, at });
}

/**
 * Since when the account that was connected last is the one of the project, without another
 * in between. Disconnecting it and connecting it again does not begin anew: both figures
 * are of the same business. `id` names this time and no other, so going back to an earlier
 * account gives a new one.
 */
export function accountStretch(
  key: ProjectKey,
  mode: StripeMode,
): { id: number; accountId: string; since: number } | null {
  const periods = listAccountPeriods(key, mode);
  const accountId = periods.at(-1)?.accountId;
  if (accountId === undefined) return null;
  const before = periods.map((p) => p.accountId !== accountId).lastIndexOf(true);
  const first = periods[before + 1]!;
  return { id: first.id, accountId, since: first.connectedAt };
}

/** Times from `from` on and before `to` in which another account than this was connected. */
export const otherAccountPeriods = (
  key: ProjectKey & { accountId: string },
  mode: StripeMode,
  from: number,
  to: number,
): AccountPeriod[] =>
  listAccountPeriods(key, mode).filter(
    (p) => p.accountId !== key.accountId && p.connectedAt < to && (p.disconnectedAt ?? to) > from,
  );
