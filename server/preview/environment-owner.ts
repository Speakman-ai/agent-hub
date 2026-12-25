/**
 * Who, if anyone, still wants an environment. Looked up by runner ref in the
 * organizations' databases, so it covers QA and PR environments wherever they
 * run.
 */
import type { OrgDatabase } from '../org-databases.js';

export type EnvironmentOwner =
  /** Booting, in use, or a teardown its own record keeps retrying. */
  | { state: 'live' }
  /** `reason` says why nobody owns it. */
  | { state: 'gone'; reason: string }
  /** A database that might hold the record could not be read. */
  | { state: 'unknown'; reason: string };

export interface EnvironmentIdentity {
  /** The row's `runner_ref`. */
  ref: string;
  /** Org recorded when it was created, empty when unknown. */
  orgId: string;
  /** The key given to the runner, `qa-<id>` for QA environments. */
  key: string;
}

const LIVE_PR_STATUSES = new Set(['queued', 'building', 'ready']);

/** The record's own verdict, or null when this database has no record. */
function recordedOwner(org: OrgDatabase, ref: string): EnvironmentOwner | null {
  const { db } = org.handle!;
  const qa = db
    .prepare('SELECT cleanup FROM finalize_qa_environments WHERE runner_ref = ?')
    .get(ref) as { cleanup: string } | undefined;
  if (qa) {
    return qa.cleanup === 'done'
      ? { state: 'gone', reason: 'its QA environment had already ended' }
      : { state: 'live' };
  }
  const pr = db
    .prepare(
      `SELECT status, runner_ref AS runnerRef FROM pr_environments
        WHERE runner_ref = @ref OR json_extract(cleanup_target, '$.runnerRef') = @ref`,
    )
    .all({ ref }) as Array<{ status: string; runnerRef: string | null }>;
  if (!pr.length) return null;
  if (pr.some((r) => r.runnerRef === ref && LIVE_PR_STATUSES.has(r.status))) {
    return { state: 'live' };
  }
  return { state: 'gone', reason: `its PR environment is ${pr[0].status}` };
}

export function findEnvironmentOwner(
  env: EnvironmentIdentity,
  orgs: readonly OrgDatabase[],
): EnvironmentOwner {
  const unreadable = new Set<string>();
  for (const org of orgs) {
    if (!org.handle) {
      if (org.error) unreadable.add(org.orgId);
      continue;
    }
    try {
      const owner = recordedOwner(org, env.ref);
      if (owner) return owner;
    } catch {
      unreadable.add(org.orgId);
    }
  }
  // The org it was created in must be there to say it has no record. One that
  // was deleted is not listed.
  const own = orgs.find((org) => org.orgId === env.orgId);
  if (own && (!own.handle || unreadable.has(own.orgId))) {
    return { state: 'unknown', reason: `org ${env.orgId} has no readable database` };
  }
  // For a QA environment that settles it: its record is written there first. A
  // PR environment's org is the one that was active at the time, so its record
  // may be in any database that cannot be read.
  if (unreadable.size && !(env.orgId && env.key.startsWith('qa-'))) {
    return { state: 'unknown', reason: `cannot read org ${[...unreadable].join(', ')}` };
  }
  return { state: 'gone', reason: 'no environment record names it' };
}
