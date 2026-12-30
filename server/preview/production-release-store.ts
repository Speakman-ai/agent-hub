/**
 * Rows of production deploys (`production_releases` and `production_deploy_queue`, DDL
 * in `deploy/deployment-schema.ts`). No decisions here.
 */
import { getDb } from '../db.js';
import type {
  ProductionMigrationState,
  ProductionReleaseKind,
  ProductionReleaseWire,
} from '../../shared/utils/productionDeploy.js';

export interface ProductionRelease {
  deploymentId: string;
  projectId: string;
  kind: ProductionReleaseKind;
  instanceId: string | null;
  previousInstanceId: string | null;
  fromRef: string | null;
  commits: number | null;
  migration: ProductionMigrationState;
  watchedBy: 'host' | 'url';
  beganAt: number | null;
  switchStartedAt: number | null;
  switchedAt: number | null;
  undoStartedAt: number | null;
  undoneAt: number | null;
  finished: boolean;
}

const COLUMNS = {
  deploymentId: 'deployment_id',
  projectId: 'project_id',
  kind: 'kind',
  instanceId: 'instance_id',
  previousInstanceId: 'previous_instance_id',
  fromRef: 'from_ref',
  commits: 'commits',
  migration: 'migration',
  watchedBy: 'watched_by',
  beganAt: 'began_at',
  switchStartedAt: 'switch_started_at',
  switchedAt: 'switched_at',
  undoStartedAt: 'undo_started_at',
  undoneAt: 'undone_at',
  finished: 'finished',
} as const satisfies Record<keyof ProductionRelease, string>;

type Row = Record<string, string | number | null>;

function toRelease(row: Row): ProductionRelease {
  const release = Object.fromEntries(
    Object.entries(COLUMNS).map(([key, column]) => [key, row[column]]),
  ) as unknown as ProductionRelease;
  return { ...release, finished: row.finished === 1 };
}

const select = (where: string, ...params: unknown[]): ProductionRelease[] =>
  (
    getDb()
      .prepare(`SELECT * FROM production_releases ${where}`)
      .all(...params) as Row[]
  ).map(toRelease);

const bound = (values: Partial<ProductionRelease>) =>
  Object.fromEntries(
    Object.entries(values).map(([k, v]) => [k, typeof v === 'boolean' ? Number(v) : v]),
  );

export const getRelease = (deploymentId: string): ProductionRelease | null =>
  select('WHERE deployment_id = ?', deploymentId)[0] ?? null;

/** Oldest first. */
export const listOpenReleases = (projectId?: string): ProductionRelease[] =>
  projectId === undefined
    ? select('WHERE finished = 0 ORDER BY rowid')
    : select('WHERE finished = 0 AND project_id = ? ORDER BY rowid', projectId);

export function insertRelease(
  release: Pick<ProductionRelease, 'deploymentId' | 'projectId' | 'kind' | 'watchedBy'> &
    Partial<ProductionRelease>,
): void {
  const keys = Object.keys(release) as Array<keyof ProductionRelease>;
  getDb()
    .prepare(
      `INSERT INTO production_releases (${keys.map((k) => COLUMNS[k]).join(', ')})
       VALUES (${keys.map((k) => `@${k}`).join(', ')})`,
    )
    .run(bound(release));
}

export function patchRelease(
  deploymentId: string,
  patch: Partial<Omit<ProductionRelease, 'deploymentId' | 'projectId' | 'kind'>>,
): void {
  const keys = Object.keys(patch) as Array<keyof ProductionRelease>;
  getDb()
    .prepare(
      `UPDATE production_releases SET ${keys.map((k) => `${COLUMNS[k]} = @${k}`).join(', ')}
        WHERE deployment_id = @deploymentId`,
    )
    .run({ ...bound(patch), deploymentId });
}

/** What the API shows of it, or null for any other deployment. */
export function productionReleaseWire(deploymentId: string): ProductionReleaseWire | null {
  const release = getRelease(deploymentId);
  if (!release) return null;
  const { kind, fromRef, commits, migration } = release;
  return { kind, fromRef, commits, migration };
}

export interface QueuedDeploy {
  projectId: string;
  commitSha: string;
  meta: unknown;
  failures: number;
}

const toQueued = (r: Row): QueuedDeploy => ({
  projectId: r.project_id as string,
  commitSha: r.commit_sha as string,
  meta: r.meta === null ? undefined : JSON.parse(r.meta as string),
  failures: r.failures as number,
});

export function listQueuedDeploys(): QueuedDeploy[] {
  const rows = getDb().prepare('SELECT * FROM production_deploy_queue ORDER BY requested_at').all();
  return (rows as Row[]).map(toQueued);
}

export function getQueuedDeploy(projectId: string): QueuedDeploy | null {
  const row = getDb()
    .prepare('SELECT * FROM production_deploy_queue WHERE project_id = ?')
    .get(projectId) as Row | undefined;
  return row ? toQueued(row) : null;
}

/** One place per project: a later commit takes the place of the one that waits. */
export function queueDeploy(input: {
  projectId: string;
  commitSha: string;
  meta?: unknown;
  now: number;
}): void {
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO production_deploy_queue
         (project_id, commit_sha, meta, failures, requested_at) VALUES (?, ?, ?, 0, ?)`,
    )
    .run(
      input.projectId,
      input.commitSha,
      input.meta == null ? null : JSON.stringify(input.meta),
      input.now,
    );
}

export function countQueueFailure(projectId: string, commitSha: string): void {
  getDb()
    .prepare(
      `UPDATE production_deploy_queue SET failures = failures + 1
        WHERE project_id = ? AND commit_sha = ?`,
    )
    .run(projectId, commitSha);
}

/** Without `commitSha`, whatever waits. With it, only while it is still that one. */
export function unqueueDeploy(projectId: string, commitSha?: string): boolean {
  return (
    getDb()
      .prepare(
        `DELETE FROM production_deploy_queue
          WHERE project_id = @projectId AND commit_sha = COALESCE(@commitSha, commit_sha)`,
      )
      .run({ projectId, commitSha: commitSha ?? null }).changes > 0
  );
}

/** A new project with the same id starts with no deploy of this one under way. */
export function deleteProjectReleases(projectId: string): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare(
      `UPDATE deployments SET status = 'cancelled', error = 'The project was deleted.'
        WHERE status IN ('pending', 'awaiting_approval', 'running')
          AND id IN (SELECT deployment_id FROM production_releases WHERE project_id = ?)`,
    ).run(projectId);
    db.prepare(
      `DELETE FROM deployment_environments
        WHERE project_id = ? AND EXISTS (
          SELECT 1 FROM production_releases r JOIN deployments d ON d.id = r.deployment_id
           WHERE r.project_id = deployment_environments.project_id
             AND d.environment = deployment_environments.name)`,
    ).run(projectId);
    db.prepare('DELETE FROM production_releases WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM production_deploy_queue WHERE project_id = ?').run(projectId);
  })();
}
