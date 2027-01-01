/**
 * Whether what was merged for a security finding repaired it.
 *
 * A scan of the repository reads the newest commit and stores nothing when the branch moved
 * meanwhile, so what it finds after the merge is in the merged code. The live site shows a
 * merge only once it was deployed: what counts there is whether the deployment a scan looked
 * at contains the merge commit. Times decide only where the repository cannot say, because
 * the merge commit is not known or the deployed commit is not in it.
 *
 * A merged fix that does not go live must not hide its finding for ever. After
 * {@link FIX_LIVE_WAIT_MS} without a deployment that contains it, a scan that still finds
 * the problem ends the wait.
 */
import { getDb } from './db.js';
import { getDeployment } from './deploy/deployment-store.js';
import { plainIsAncestor } from './finalize/git-ancestry.js';
import { isFullSha } from './native-pr/git-read.js';
import { bareRepoPath } from './native-pr/host.js';
import { parseNativePrUrl } from './native-pr/url.js';
import { PRODUCTION_ENVIRONMENT } from './preview/production-environment.js';
import type { ScanEvidence } from './security-evidence-store.js';
import type { FindingWork } from './security-findings.js';
import type { DeploymentRow, KanbanCardRow } from './types.js';

export const FIX_LIVE_WAIT_MS = 24 * 60 * 60_000;
const SECOND = 1000;

export interface FixMerge {
  at: number;
  /** The commit on the default branch, when it is known. */
  sha: string | null;
}

/** `pending`: no scan could tell yet. `not_live`: merged, and still not deployed. */
export type FixOutcome = 'pending' | 'still_found' | 'not_live';

export const FIX_OUTCOME_NOTES: Record<Exclude<FixOutcome, 'pending'>, string> = {
  still_found: 'A scan after the merge still finds this.',
  not_live:
    'A fix was merged, but the live site still runs a version without it, and a scan still finds this.',
};

const sqlMs = (sql: string): number => Date.parse(`${sql.slice(0, 19).replace(' ', 'T')}Z`);

/** What was merged for the finding since it opened, or when its card was done. */
export function mergeOfFinding(
  row: Pick<FindingWork, 'project_id' | 'opened_at'>,
  card: KanbanCardRow,
): FixMerge | null {
  const pr = parseNativePrUrl(card.pr_url);
  if (pr?.projectId === row.project_id) {
    const merged = getDb()
      .prepare(
        `SELECT merged_at AS at, merged_sha AS sha FROM pull_requests
          WHERE project_id = ? AND number = ? AND status = 'merged' AND merged_at > ?`,
      )
      .get(row.project_id, pr.number, row.opened_at) as FixMerge | undefined;
    if (merged) return merged;
  }
  const done = (card as { completed_at?: string | null }).completed_at;
  return done ? { at: sqlMs(done), sha: null } : null;
}

/** Whether a scan of the repository after the merge found it all the same. */
export const foundInMergedCode = (
  row: Pick<FindingWork, 'last_seen_at'>,
  mergedAt: number,
): boolean => row.last_seen_at > mergedAt + SECOND;

/** The production deployment that was live when a scan last saw the finding. */
function deploymentThatWasScanned(
  row: Pick<FindingWork, 'project_id' | 'last_seen_at'>,
): DeploymentRow | null {
  const scans = getDb()
    .prepare(
      `SELECT data FROM evidence_events
        WHERE project_id = ? AND kind = 'scan' AND at >= ?
          AND json_extract(data, '$.startedAt') <= ? ORDER BY at, rowid`,
    )
    .pluck()
    .all(row.project_id, row.last_seen_at, row.last_seen_at) as string[];
  const scan = scans
    .map((data) => JSON.parse(data) as ScanEvidence)
    .find((s) => s.runs.some((r) => r.category === 'live_site' && r.status === 'succeeded'));
  // A scan that followed a deployment says which.
  if (scan?.deploymentId) return getDeployment(scan.deploymentId);
  return (getDb()
    .prepare(
      `SELECT * FROM deployments
        WHERE project_id = ? AND environment = ? AND status = 'success'
          AND CAST(strftime('%s', completed_at) AS INTEGER) * 1000 + 1000 <= ?
        ORDER BY datetime(completed_at) DESC, rowid DESC LIMIT 1`,
    )
    .get(row.project_id, PRODUCTION_ENVIRONMENT, scan?.startedAt ?? row.last_seen_at) ??
    null) as DeploymentRow | null;
}

async function containsMerge(deployment: DeploymentRow, merge: FixMerge): Promise<boolean> {
  const known =
    merge.sha && isFullSha(merge.sha) && isFullSha(deployment.ref)
      ? await plainIsAncestor(bareRepoPath(deployment.project_id), merge.sha, deployment.ref)
      : null;
  // Stored in whole seconds.
  return known ?? sqlMs(deployment.created_at) >= merge.at - SECOND;
}

export async function fixOutcome(
  row: Pick<FindingWork, 'project_id' | 'category' | 'last_seen_at'>,
  merge: FixMerge,
  now: number,
): Promise<FixOutcome> {
  if (row.category !== 'live_site') {
    return foundInMergedCode(row, merge.at) ? 'still_found' : 'pending';
  }
  if (row.last_seen_at <= merge.at) return 'pending';
  const scanned = deploymentThatWasScanned(row);
  if (scanned && (await containsMerge(scanned, merge))) return 'still_found';
  return now - merge.at >= FIX_LIVE_WAIT_MS ? 'not_live' : 'pending';
}
