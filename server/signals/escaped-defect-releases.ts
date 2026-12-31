/**
 * Which cards a release put on an environment, read from the deployments this
 * Hub ran. Projects that deploy elsewhere have none, and get no match from here.
 */
import type { DbHandle } from '../db.js';
import type { DeploymentRow } from '../types.js';
import { deploymentReleaseLabel } from '../../shared/utils/deploymentReleaseLabel.js';

type ReleaseRow = DeploymentRow & { seq: number };

const ROLLBACK_TRIGGERS = new Set(['rollback', 'auto_rollback']);

function successfulDeployments({ db }: DbHandle, projectId: string): ReleaseRow[] {
  return db
    .prepare(
      `SELECT *, rowid AS seq FROM deployments
        WHERE project_id = ? AND status = 'success' ORDER BY rowid`,
    )
    .all(projectId) as ReleaseRow[];
}

function cardsOf({ db }: DbHandle, deployments: readonly DeploymentRow[]): Set<string> {
  const cards = db
    .prepare(
      `SELECT card_id FROM deployment_release_items
        WHERE deployment_id = ? AND inclusion_status = 'included'`,
    )
    .pluck();
  return new Set(deployments.flatMap((d) => cards.all(d.id) as string[]));
}

const plain = (release: string): string =>
  release
    .trim()
    .toLowerCase()
    .replace(/^v(?=\d)/, '');

function isRelease(deployment: DeploymentRow, release: string): boolean {
  const wanted = plain(release);
  const ref = plain(deployment.ref.replace(/^refs\/tags\//, ''));
  if (!wanted) return false;
  if (ref === wanted || plain(deploymentReleaseLabel(deployment).label) === wanted) return true;
  return /^[0-9a-f]{7,40}$/.test(wanted) && ref.startsWith(wanted);
}

const startedMs = (d: DeploymentRow): number => Date.parse(`${d.created_at.replace(' ', 'T')}Z`);

/**
 * The cards of the deployments that brought `release` to the environment before
 * `seenAt`. Null when no deployment did, so nothing is known about the release.
 * An evidence environment can say more than its name, such as "production, us-east-1".
 */
export function cardsOfRelease(
  org: DbHandle,
  projectId: string,
  evidence: { release?: string | null; environment?: string | null },
  seenAt: number,
): Set<string> | null {
  const { release } = evidence;
  if (!release) return null;
  const environments = (evidence.environment ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  const deployments = successfulDeployments(org, projectId).filter(
    (d) =>
      !ROLLBACK_TRIGGERS.has(d.trigger) &&
      startedMs(d) <= seenAt &&
      isRelease(d, release) &&
      (environments.length === 0 || environments.includes(d.environment.toLowerCase())),
  );
  const cards = cardsOf(org, deployments);
  return cards.size > 0 ? cards : null;
}

/**
 * The cards a rollback took off its environment: those of every release that went
 * live after the one it restores. `source_deployment_id` names the restored
 * release, which is the good one.
 */
export function cardsRolledBack(
  org: DbHandle,
  rollback: DeploymentRow,
): { cards: Set<string>; from: ReleaseRow; to: ReleaseRow } | null {
  const seq = org.db
    .prepare('SELECT rowid FROM deployments WHERE id = ?')
    .pluck()
    .get(rollback.id) as number;
  const live = successfulDeployments(org, rollback.project_id).filter(
    (d) => d.environment === rollback.environment && d.seq < seq,
  );
  // An earlier rollback to the same release also ends where the bad releases begin.
  const good = live
    .filter((d) => d.id === rollback.source_deployment_id || d.ref === rollback.ref)
    .at(-1);
  if (!good) return null;
  const undone = live.filter((d) => d.seq > good.seq && !ROLLBACK_TRIGGERS.has(d.trigger));
  const from = undone.at(-1);
  return from ? { cards: cardsOf(org, undone), from, to: good } : null;
}

/**
 * The cards an earlier rollback of the same release was already traced to. The release
 * is taken back once, however often that is tried: `from` went live before both.
 */
export function cardsBlamedBefore(
  { db }: DbHandle,
  rollback: DeploymentRow,
  from: ReleaseRow,
): Set<string> {
  const cards = db
    .prepare(
      `SELECT e.cause_card_id FROM escaped_defects e JOIN deployments d ON d.id = e.defect_id
        WHERE e.project_id = ? AND e.defect_kind = 'rollback'
          AND d.environment = ? AND d.rowid > ? AND d.id <> ?`,
    )
    .pluck()
    .all(rollback.project_id, rollback.environment, from.seq, rollback.id) as string[];
  return new Set(cards);
}
