/** Rows of the live apps (`production-environment-schema.ts`). No decisions here. */
import { getOrgsDb } from '../orgs.js';
import { decryptSecret, encryptSecret } from '../secret-crypto.js';
import { lastWholeLines } from '../finalize/production-job-wire.js';
import { assertProductionPlan, type ProductionAppPlan } from './production-app-plan.js';
import type { ProductionAppSize } from './production-app-size.js';
import type { ProductionState } from '../../shared/utils/productionEnvironment.js';

export interface ProductionInstance {
  id: string;
  orgId: string;
  projectId: string;
  /** Its place on the pool (`production-host-pool.ts`). */
  slot: string;
  size: ProductionAppSize;
  /** Null until the build has resolved it. */
  commitSha: string | null;
  imageId: string;
  state: ProductionState;
  reason: string | null;
  detail: string | null;
  hasPlan: boolean;
  /** Services that keep data somewhere that does not last. */
  ephemeral: string[];
  /** Steps of the `preview` block, which are not run in production. */
  skippedSteps: string[];
  archive: 'none' | 'stored' | 'removed';
  buildJobId: string | null;
  buildAttempts: number;
  startJobId: string | null;
  startAttempts: number;
  /** The machine it was started on, which is no longer the one it is placed on after a loss. */
  hostInstanceId: string | null;
  /** Where it answers, on that machine's container network. */
  address: string | null;
  port: number | null;
  /** The machine's address in the VPC, where the edge finds the app at `edgePort`. */
  edgeHost: string | null;
  edgePort: number | null;
  /** What its host asks of it directly, besides the health path, and the last answer. */
  checkUrl: string | null;
  checkStatus: number | null;
  checkError: string | null;
  /** 1: live, but its health path did not answer last time. */
  silent: 0 | 1;
  /** What the machine last said: a `ProductionAppStatus`, `incomplete` or `missing`. */
  reportedStatus: string | null;
  reportedDetail: string | null;
  reportedAt: number | null;
  restarts: number;
  /** The last total of its host, and since when that one counts. */
  restartedSince: number | null;
  restartedTotal: number;
  logs: string | null;
  noticeKey: string | null;
  noticeSentAt: number | null;
  startedBy: string | null;
  createdAt: number;
  updatedAt: number;
  liveSince: number | null;
  stopRequestedAt: number | null;
  /** Nothing of it is on a host any more. */
  endedAt: number | null;
  /** Its project was deleted. */
  purge: boolean;
}

const COLUMNS = {
  commitSha: 'commit_sha',
  state: 'state',
  reason: 'reason',
  detail: 'detail',
  archive: 'archive',
  buildJobId: 'build_job_id',
  buildAttempts: 'build_attempts',
  startJobId: 'start_job_id',
  startAttempts: 'start_attempts',
  hostInstanceId: 'host_instance_id',
  address: 'address',
  port: 'port',
  edgeHost: 'edge_host',
  edgePort: 'edge_port',
  checkUrl: 'check_url',
  checkStatus: 'check_status',
  checkError: 'check_error',
  silent: 'silent',
  reportedStatus: 'reported_status',
  reportedDetail: 'reported_detail',
  reportedAt: 'reported_at',
  restarts: 'restarts',
  restartedSince: 'restarted_since',
  restartedTotal: 'restarted_total',
  logs: 'logs',
  noticeKey: 'notice_key',
  noticeSentAt: 'notice_sent_at',
  liveSince: 'live_since',
  stopRequestedAt: 'stop_requested_at',
  endedAt: 'ended_at',
} as const satisfies Partial<Record<keyof ProductionInstance, string>>;

export type ProductionInstancePatch = Partial<Pick<ProductionInstance, keyof typeof COLUMNS>>;

type Row = Record<string, string | number | null>;

function toInstance(r: Row): ProductionInstance {
  const rest = Object.fromEntries(
    Object.entries(COLUMNS).map(([key, column]) => [key, r[column]]),
  ) as unknown as Pick<ProductionInstance, keyof typeof COLUMNS>;
  return {
    ...rest,
    id: r.id as string,
    orgId: r.org_id as string,
    projectId: r.project_id as string,
    slot: r.slot as string,
    size: r.size as ProductionAppSize,
    imageId: r.image_id as string,
    hasPlan: r.plan_ciphertext !== null,
    ephemeral: JSON.parse(r.ephemeral as string) as string[],
    skippedSteps: JSON.parse(r.skipped_steps as string) as string[],
    startedBy: r.started_by as string | null,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
    purge: r.purge === 1,
  };
}

const select = (where: string, ...params: unknown[]): ProductionInstance[] =>
  (
    getOrgsDb()
      .prepare(`SELECT * FROM production_instances ${where}`)
      .all(...params) as Row[]
  ).map(toInstance);

export const getInstance = (id: string): ProductionInstance | null =>
  select('WHERE id = ?', id)[0] ?? null;

export const getInstanceByJob = (jobId: string): ProductionInstance | null =>
  select('WHERE build_job_id = ? OR start_job_id = ?', jobId, jobId)[0] ?? null;

/** Every app that is, or may still be, on a host. All organizations. */
export const listOpenInstances = (): ProductionInstance[] =>
  select('WHERE ended_at IS NULL ORDER BY created_at, rowid');

/** Of those, the ones visitors are meant to get. */
export const listCurrentInstances = (): ProductionInstance[] =>
  select(
    'WHERE ended_at IS NULL AND id IN (SELECT current_instance_id FROM production_environments)',
  );

export const listOpenInstancesOn = (hostInstanceId: string): ProductionInstance[] =>
  select('WHERE ended_at IS NULL AND host_instance_id = ?', hostInstanceId);

/** Newest first. Those of a deleted project with the same id are left out. */
export const listProjectInstances = (orgId: string, projectId: string): ProductionInstance[] =>
  select(
    'WHERE org_id = ? AND project_id = ? AND purge = 0 ORDER BY created_at DESC, rowid DESC',
    orgId,
    projectId,
  );

export const listOpenSlots = (orgId: string, projectId: string): string[] =>
  select('WHERE org_id = ? AND project_id = ? AND ended_at IS NULL', orgId, projectId).map(
    (i) => i.slot,
  );

export const listStoredArchives = (): ProductionInstance[] =>
  select("WHERE archive = 'stored' ORDER BY created_at DESC, rowid DESC");

export const listUnsentNotices = (): ProductionInstance[] =>
  select('WHERE notice_key IS NOT NULL AND notice_sent_at IS NULL');

export function insertInstance(
  input: Pick<
    ProductionInstance,
    'id' | 'orgId' | 'projectId' | 'slot' | 'size' | 'commitSha' | 'imageId' | 'startedBy'
  > & { copyPlanOf: string | null; now: number },
): void {
  const { copyPlanOf, now } = input;
  getOrgsDb()
    .prepare(
      `INSERT INTO production_instances
         (id, org_id, project_id, slot, size, commit_sha, image_id, state, plan_ciphertext,
          redaction_ciphertext, ephemeral, skipped_steps, started_by, created_at, updated_at)
       SELECT @id, @orgId, @projectId, @slot, @size, @commitSha, @imageId, @state,
              (SELECT plan_ciphertext FROM production_instances WHERE id = @copyPlanOf),
              (SELECT redaction_ciphertext FROM production_instances WHERE id = @copyPlanOf),
              COALESCE((SELECT ephemeral FROM production_instances WHERE id = @copyPlanOf), '[]'),
              COALESCE((SELECT skipped_steps FROM production_instances WHERE id = @copyPlanOf), '[]'),
              @startedBy, @now, @now`,
    )
    .run({
      id: input.id,
      orgId: input.orgId,
      projectId: input.projectId,
      slot: input.slot,
      size: input.size,
      commitSha: input.commitSha,
      imageId: input.imageId,
      state: copyPlanOf ? 'starting' : 'building',
      copyPlanOf,
      startedBy: input.startedBy,
      now,
    });
}

export function patchInstance(id: string, patch: ProductionInstancePatch, now = Date.now()): void {
  const entries = Object.entries(patch) as Array<[keyof typeof COLUMNS, unknown]>;
  if (!entries.length) return;
  getOrgsDb()
    .prepare(
      `UPDATE production_instances
          SET ${entries.map(([key]) => `${COLUMNS[key]} = @${key}`).join(', ')}, updated_at = @now
        WHERE id = @id`,
    )
    .run({ ...patch, id, now });
}

/** Encrypted, because the containers' variables are in it. */
export function savePlan(id: string, plan: ProductionAppPlan, now = Date.now()): void {
  getOrgsDb()
    .prepare(
      'UPDATE production_instances SET plan_ciphertext = ?, ephemeral = ?, updated_at = ? WHERE id = ?',
    )
    .run(encryptSecret(JSON.stringify(plan)), JSON.stringify(plan.ephemeral), now, id);
}

export function saveSkippedSteps(id: string, steps: readonly string[]): void {
  getOrgsDb()
    .prepare('UPDATE production_instances SET skipped_steps = ? WHERE id = ?')
    .run(JSON.stringify(steps), id);
}

/** Throws when there is none, or it cannot be read any more. */
export function loadPlan(id: string): ProductionAppPlan {
  const blob = getOrgsDb()
    .prepare('SELECT plan_ciphertext FROM production_instances WHERE id = ?')
    .pluck()
    .get(id) as string | null | undefined;
  if (!blob) throw new Error('This app has not been built.');
  return assertProductionPlan(JSON.parse(decryptSecret(blob)));
}

const redactionOf = (id: string): string | null =>
  (getOrgsDb()
    .prepare('SELECT redaction_ciphertext FROM production_instances WHERE id = ?')
    .pluck()
    .get(id) ?? null) as string | null;

export const hasRedactionValues = (id: string): boolean => redactionOf(id) !== null;

/** Secret. Only for `production-redaction.ts` and `billing/stripe-app-env.ts`. */
export function loadRedactionValues(id: string): string[] {
  const blob = redactionOf(id);
  return blob === null ? [] : (JSON.parse(decryptSecret(blob)) as string[]);
}

export function saveRedactionValues(id: string, values: readonly string[]): void {
  getOrgsDb()
    .prepare('UPDATE production_instances SET redaction_ciphertext = ? WHERE id = ? AND purge = 0')
    .run(encryptSecret(JSON.stringify(values)), id);
}

export const listInstancesWithoutRedaction = (): ProductionInstance[] =>
  select('WHERE redaction_ciphertext IS NULL AND purge = 0');

export const keptLogs = (text: string): string => lastWholeLines(text);

export function getCurrentInstanceId(orgId: string, projectId: string): string | null {
  return (getOrgsDb()
    .prepare(
      'SELECT current_instance_id FROM production_environments WHERE org_id = ? AND project_id = ?',
    )
    .pluck()
    .get(orgId, projectId) ?? null) as string | null;
}

export function setCurrentInstanceId(
  orgId: string,
  projectId: string,
  instanceId: string,
  now = Date.now(),
): void {
  getOrgsDb()
    .prepare(
      `INSERT INTO production_environments (org_id, project_id, current_instance_id, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(org_id, project_id) DO UPDATE SET current_instance_id = excluded.current_instance_id`,
    )
    .run(orgId, projectId, instanceId, now);
}

/** Projects with a production environment, in one organization. */
export const listEnvironmentProjects = (orgId: string): string[] =>
  getOrgsDb()
    .prepare('SELECT project_id FROM production_environments WHERE org_id = ? ORDER BY created_at')
    .pluck()
    .all(orgId) as string[];

/** Forget a deleted project's environment. Its open instances stay until their host let go of them. */
export function purgeEnvironment(orgId: string, projectId: string): void {
  const db = getOrgsDb();
  db.transaction(() => {
    for (const table of ['production_environments', 'production_minutes']) {
      db.prepare(`DELETE FROM ${table} WHERE org_id = ? AND project_id = ?`).run(orgId, projectId);
    }
    db.prepare(
      `UPDATE production_instances
          SET purge = 1, plan_ciphertext = NULL, redaction_ciphertext = NULL, logs = NULL,
              notice_key = NULL
        WHERE org_id = ? AND project_id = ?`,
    ).run(orgId, projectId);
  })();
}
