/**
 * Tells admins, once per environment, that its cleanup keeps failing.
 *
 * Every minute this reads what is owed: QA and PR environments of every
 * organization whose teardown is not confirmed, and removals the sweep could
 * not make. `isCleanupStuck` says which of those a person should know about.
 *
 * `environment_cleanup_alerts` in orgs.db holds one row per environment, keyed by
 * its runner ref, so a record and the sweep failing on the same environment are
 * one warning, and a restart does not repeat it. The row is written before the
 * notification is sent and marked once every admin has it in their inbox or has
 * turned the inbox off for it. Until then each check sends it to the admins still
 * missing, and to nobody else. When the cleanup is no longer owed, the notification is rewritten
 * and marked read. An organization that cannot be read keeps its warnings.
 *
 * Admins of the environment's own organization are told. The project is named
 * only to those who can view it, and the error is told only to them too, since it
 * can name the project's paths or stack. Whoever cannot be shown to have access,
 * for instance because no record says which project it was, gets neither.
 * For an environment of an unknown organization
 * the active organization's admins are told, without details.
 */
import type { OrgDatabase } from '../org-databases.js';
import { createQaEnvironmentStore } from '../finalize/qa-environment-store.js';
import { listMembersForOrg } from '../memberships-store.js';
import { listUserIdsBySourceKey, settleNotificationsBySourceKey } from '../notifications-store.js';
import { getActiveOrgId, getAllOrgs, getOrgsDb } from '../orgs.js';
import { hasAtLeastRole } from '../roles.js';
import type { BroadcastFn } from '../types.js';
import { listEnvironmentCleanups } from './environment-cleanup-log.js';
import { ENVIRONMENT_CLEANUP_STUCK_EVENT } from './environment-cleanup-event.js';
import { isCleanupStuck } from './environment-cleanup-stuck.js';
import { findSweptEnvironment, listRunningPrEnvironments } from './running-environments.js';

/** Runs every minute. */
export const ENVIRONMENT_CLEANUP_ALERTS_CRON = '* * * * *';

const REASON_CHARS = 200;
const SWEEP_LOG_ROWS = 500;
/** As long as an unread notification lives. */
const KEEP_RESOLVED_MS = 90 * 24 * 60 * 60_000;

export interface EnvironmentCleanupAlertDeps {
  orgs: () => OrgDatabase[];
  /** The notification fan-out. Resolves to the users who need no other try. */
  notify: (event: Record<string, unknown>) => Promise<{ settled: string[] }>;
  /** Users who may view a project of the active organization. */
  projectViewers: (projectId: string) => string[];
  projectName: (projectId: string) => string;
  countUnread: (userId: string) => number;
  broadcast: BroadcastFn;
  now?: () => number;
  log?: (msg: string) => void;
}

/** One environment whose resources are not confirmed gone. */
interface OwedCleanup {
  key: string;
  /** Null when no organization of this Hub is known for it. */
  orgId: string | null;
  label: 'QA environment' | 'PR environment' | 'leftover environment';
  /** Null when no readable record says so. */
  projectId: string | null;
  /** The commit or pull request. */
  source: string | null;
  attempts: number;
  since: number;
  error: string | null;
}

interface AlertRow {
  key: string;
  source_key: string;
  org_id: string | null;
  notified_at: number | null;
  settled_users: string | null;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Everything owed, and the organizations that could not be asked. */
function readOwed(orgs: OrgDatabase[]): {
  owed: Map<string, OwedCleanup>;
  unreadable: Set<string>;
} {
  const owed = new Map<string, OwedCleanup>();
  const unreadable = new Set<string>();
  for (const { orgId, handle, error } of orgs) {
    if (!handle) {
      if (error) unreadable.add(orgId);
      continue;
    }
    try {
      const rows: OwedCleanup[] = [];
      for (const env of createQaEnvironmentStore(handle.db).listOwed()) {
        if (env.cleanup !== 'pending') continue;
        rows.push({
          key: env.runnerRef,
          orgId,
          label: 'QA environment',
          projectId: env.projectId,
          source: env.headSha.slice(0, 7),
          attempts: env.cleanupAttempts,
          since: env.cleanupSince ?? env.createdAt,
          error: env.cleanupError,
        });
      }
      for (const row of listRunningPrEnvironments(handle)) {
        if (row.cleanup_pending !== 1) continue;
        const target = row.cleanup_target
          ? (JSON.parse(row.cleanup_target) as { runnerRef?: string | null })
          : null;
        rows.push({
          key: target?.runnerRef ?? `pr:${row.id}`,
          orgId,
          label: 'PR environment',
          projectId: row.project_id,
          source: `PR #${row.pr_number}`,
          attempts: row.cleanup_attempts,
          since: row.cleanup_since ?? row.updated_at,
          error: row.cleanup_error,
        });
      }
      for (const row of rows) owed.set(row.key, row);
    } catch {
      unreadable.add(orgId);
    }
  }
  const byId = new Map(orgs.map((o) => [o.orgId, o]));
  for (const entry of listEnvironmentCleanups(SWEEP_LOG_ROWS)) {
    // The environment's own record says more.
    if (entry.outcome !== 'failed' || owed.has(entry.ref)) continue;
    const org = entry.orgId === null ? undefined : byId.get(entry.orgId);
    let swept: ReturnType<typeof findSweptEnvironment> | null = null;
    try {
      if (org?.handle) swept = findSweptEnvironment(org.handle.db, entry.ref);
    } catch {
      // Unreadable, so its project stays unknown.
    }
    owed.set(entry.ref, {
      key: entry.ref,
      orgId: org?.orgId ?? null,
      label: 'leftover environment',
      projectId: swept?.projectId ?? null,
      source: swept?.prNumber ? `PR #${swept.prNumber}` : (swept?.commit ?? null),
      attempts: entry.attempts,
      since: entry.firstAt,
      error: entry.detail,
    });
  }
  return { owed, unreadable };
}

export function createEnvironmentCleanupAlerts(deps: EnvironmentCleanupAlertDeps): {
  check: () => Promise<void>;
} {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.warn(`[env-cleanup-alerts] ${m}`));

  /** Tells every admin but those in `before` and those who have it in their inbox. */
  async function raise(env: OwedCleanup, sourceKey: string, before: string[]): Promise<void> {
    const activeOrg = getActiveOrgId();
    const orgId = env.orgId ?? activeOrg;
    const admins = listMembersForOrg(orgId)
      .filter((m) => hasAtLeastRole(m.role, 'Admin'))
      .map((m) => m.userId);
    const settled = new Set([...before, ...listUserIdsBySourceKey(sourceKey)]);
    const save = () =>
      getOrgsDb()
        .prepare('UPDATE environment_cleanup_alerts SET settled_users = ? WHERE key = ?')
        .run(JSON.stringify([...settled]), env.key);
    // Throws when the database takes no writes. Sending then would push to those
    // without an inbox row on every check, as nothing could remember it.
    save();
    const minutes = Math.max(1, Math.round((now() - env.since) / 60_000));
    const tried =
      env.attempts > 0
        ? `Cleanup failed ${env.attempts} time${env.attempts === 1 ? '' : 's'} in ${minutes} minutes`
        : `Cleanup has been pending for ${minutes} minutes`;
    const reason = env.error?.replace(/\s+/g, ' ').trim().slice(0, REASON_CHARS);

    let detailed = '';
    let informed: string[] = [];
    if (env.projectId !== null && orgId === activeOrg) {
      // Another organization's projects cannot be looked up while it is inactive.
      const what = [deps.projectName(env.projectId), env.source].filter(Boolean).join(', ');
      const viewers = new Set(deps.projectViewers(env.projectId));
      informed = admins.filter((id) => viewers.has(id));
      detailed = `${what}. ${tried}${reason ? `: ${reason}` : '.'}`;
    }
    const where =
      env.orgId !== null && env.orgId !== activeOrg
        ? ` It belongs to ${getAllOrgs().find((o) => o.id === env.orgId)?.name ?? env.orgId}.`
        : '';

    const event = {
      type: ENVIRONMENT_CLEANUP_STUCK_EVENT,
      orgId,
      sourceKey,
      title: `A ${env.label} could not be cleaned up`,
    };
    const others = admins.filter((id) => !informed.includes(id));
    for (const [group, body] of [
      [informed, `${detailed}${where}`],
      [others, `${tried}.${where}`],
    ] as const) {
      const adminUserIds = group.filter((id) => !settled.has(id));
      if (!adminUserIds.length) continue;
      for (const id of (await deps.notify({ ...event, adminUserIds, body })).settled) {
        settled.add(id);
      }
      save();
    }
    // The next check tries whoever is missing, or an admin once there is one.
    if (!admins.length || !admins.every((id) => settled.has(id))) return;
    getOrgsDb()
      .prepare('UPDATE environment_cleanup_alerts SET notified_at = ? WHERE key = ?')
      .run(now(), env.key);
  }

  function resolve(alert: AlertRow): void {
    const at = new Date(now());
    getOrgsDb()
      .prepare('UPDATE environment_cleanup_alerts SET resolved_at = ? WHERE key = ?')
      .run(at.getTime(), alert.key);
    const settled = settleNotificationsBySourceKey(
      alert.source_key,
      {
        title: 'Environment cleanup finished',
        body: 'An environment that could not be cleaned up is no longer waiting for it.',
      },
      at,
    );
    for (const { id, userId } of settled) {
      deps.broadcast({
        type: 'notification_read',
        ownerUserId: userId,
        ids: [id],
        readAt: at.toISOString(),
        unreadCount: deps.countUnread(userId),
      });
    }
  }

  async function checkOnce(): Promise<void> {
    const { owed, unreadable } = readOwed(deps.orgs());
    const db = getOrgsDb();
    const open = new Map(
      (
        db
          .prepare(
            `SELECT key, source_key, org_id, notified_at, settled_users
               FROM environment_cleanup_alerts
              WHERE resolved_at IS NULL`,
          )
          .all() as AlertRow[]
      ).map((a) => [a.key, a]),
    );
    for (const alert of open.values()) {
      if (owed.has(alert.key)) continue;
      if (alert.org_id !== null && unreadable.has(alert.org_id)) continue;
      resolve(alert);
    }
    db.prepare('DELETE FROM environment_cleanup_alerts WHERE resolved_at < ?').run(
      now() - KEEP_RESOLVED_MS,
    );
    for (const env of owed.values()) {
      const alert = open.get(env.key);
      if (alert ? alert.notified_at !== null : !isCleanupStuck(env, now())) continue;
      // A ref can get stuck again after a recovery; that is a new notification.
      const sourceKey = alert?.source_key ?? `environment_cleanup:${env.key}:${now()}`;
      if (!alert) {
        db.prepare(
          `INSERT OR REPLACE INTO environment_cleanup_alerts (key, source_key, org_id, raised_at)
           VALUES (?, ?, ?, ?)`,
        ).run(env.key, sourceKey, env.orgId, now());
      }
      try {
        await raise(env, sourceKey, JSON.parse(alert?.settled_users ?? '[]') as string[]);
      } catch (err) {
        log(`could not notify about ${env.key}: ${message(err)}`);
      }
    }
  }

  let running: Promise<void> | null = null;
  return {
    /** Joins a check that is still going. Never throws. */
    check() {
      running ??= checkOnce()
        .catch((err: unknown) => log(`check failed: ${message(err)}`))
        .finally(() => {
          running = null;
        });
      return running;
    },
  };
}
