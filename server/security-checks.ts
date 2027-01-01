/**
 * When a self-running project is scanned: on its schedule (weekly when nobody set one)
 * and after each production deploy that proved healthy, with every category that is on.
 *
 * {@link createSecurityChecks} looks at the projects of every organization each minute
 * (`security-checks` in `hub-jobs.ts`), which a second Hub does not. When a project was
 * scanned last and after which deploy is stored, so a deploy the Hub was down for is
 * followed up too. Scans run one at a time over the whole Hub, and one that runs for the
 * project already takes the place of the one that is due.
 *
 * While a merged fix of the live site waits for a scan that can tell whether it worked,
 * `security-fixes.ts` asks for one with {@link askLiveSiteScan}. It waits for a running scan.
 *
 * Scanning protects, so it goes on while the project is paused or at a cap. Only the
 * advice a model gives about findings is left out then (`security-audit/run-all.ts`).
 * While the option is off it goes on too: the app is still on the internet.
 *
 * Projects created without the option keep `security-audit/scheduled-scan.ts`.
 */
import { getDb, getStmts } from './db.js';
import { getHealthCheck } from './deploy/deploy-health-store.js';
import { getDeploymentEnvironment } from './deploy/deployment-store.js';
import { runInOrg } from './org-context.js';
import type { OrgDatabase } from './org-databases.js';
import { PRODUCTION_ENVIRONMENT } from './preview/production-environment.js';
import {
  beginSecurityScan,
  enabledSecurityCategories,
  securityCategoryEnabled,
  securityScanInProgress,
  type RunAllDeps,
} from './security-audit/run-all.js';
import {
  resolveEffectiveSchedule,
  SCHEDULE_INTERVALS_MS,
} from './security-audit/scheduled-scan.js';
import { pruneEvidence } from './security-evidence-store.js';
import type { BroadcastFn, Project } from './types.js';

export const SECURITY_CHECKS_CRON = '* * * * *';
/** After a scan that could not run at all. */
const RETRY_MS = 60 * 60_000;

export interface SecurityCheckState {
  scannedAt: number;
  /** The deployment the last one of these scans followed. */
  deploymentId: string | null;
}

export function readSecurityCheckState(projectId: string): SecurityCheckState | null {
  return (getDb()
    .prepare(
      `SELECT scanned_at AS scannedAt, deployment_id AS deploymentId
         FROM security_check_state WHERE project_id = ?`,
    )
    .get(projectId) ?? null) as SecurityCheckState | null;
}

export function saveSecurityCheckState(projectId: string, state: SecurityCheckState): void {
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO security_check_state (project_id, scanned_at, deployment_id)
       VALUES (?, ?, ?)`,
    )
    .run(projectId, state.scannedAt, state.deploymentId);
}

/** The deployment visitors are on, once it proved healthy. One with no health check has. */
export function verifiedDeployment(projectId: string): string | null {
  const id = getDeploymentEnvironment(projectId, PRODUCTION_ENVIRONMENT)?.current_deployment_id;
  const check = id ? getHealthCheck(id) : null;
  return id && (!check || check.state === 'verified') ? id : null;
}

/** What makes a scan due now, or null. */
export function dueSecurityScan(
  project: Project,
  now: number,
): { trigger: 'schedule' | 'deploy'; deploymentId: string | null } | null {
  if (!project.autonomy || project.gitHost !== 'agenthub') return null;
  const schedule = resolveEffectiveSchedule(project, 'weekly');
  if (!schedule) return null;
  const last = readSecurityCheckState(project.id);
  const deploymentId = verifiedDeployment(project.id);
  if (deploymentId && deploymentId !== last?.deploymentId) {
    return { trigger: 'deploy', deploymentId };
  }
  if (last && now - last.scannedAt < SCHEDULE_INTERVALS_MS[schedule]) return null;
  return { trigger: 'schedule', deploymentId: last?.deploymentId ?? null };
}

/** Whether the live site is scanned without a person asking for it. */
export const scansLiveSite = (project: Project): boolean =>
  !!project.autonomy &&
  project.gitHost === 'agenthub' &&
  resolveEffectiveSchedule(project, 'weekly') !== null &&
  securityCategoryEnabled(project, 'live_site');

const asked = new Set<string>();
const keyOf = (orgId: string, projectId: string): string => `${orgId}:${projectId}`;

/** Said at every look at the fixes, so a restart or a scan that came first loses nothing. */
export function askLiveSiteScan(orgId: string, projectId: string, wanted: boolean): void {
  if (wanted) asked.add(keyOf(orgId, projectId));
  else asked.delete(keyOf(orgId, projectId));
}

export interface SecurityChecksDeps {
  broadcast: BroadcastFn;
  orgs: () => OrgDatabase[];
  /** The stored projects of any organization. */
  projectsIn: (orgId: string) => readonly Project[];
  /** Stand-ins for the scanners and their sources. */
  scan?: Partial<RunAllDeps>;
  now?: () => number;
}

export function createSecurityChecks(deps: SecurityChecksDeps): { tick: () => Promise<void> } {
  const clock = deps.now ?? (() => Date.now());
  const retryAt = new Map<string, number>();

  async function check(orgId: string, projectId: string): Promise<void> {
    const project = deps.projectsIn(orgId).find((p) => p.id === projectId);
    const now = clock();
    const key = keyOf(orgId, projectId);
    if (!project || now < (retryAt.get(key) ?? 0)) return;
    pruneEvidence(projectId, now);
    const due = dueSecurityScan(project, now);
    const ofFix = !due && asked.has(key) && scansLiveSite(project);
    if ((!due && !ofFix) || securityScanInProgress(projectId)) return;
    const trigger = due?.trigger ?? 'schedule';
    const categories = due ? enabledSecurityCategories(project, trigger) : ['live_site' as const];
    if (categories.length === 0) return;
    const started = beginSecurityScan(
      { stmts: getStmts(), broadcast: deps.broadcast, ...deps.scan },
      {
        ...{ project, categories, trigger, createdBy: null },
        deploymentId: due?.trigger === 'deploy' ? due.deploymentId : null,
      },
    );
    if (!started) return;
    asked.delete(key);
    retryAt.set(key, now + RETRY_MS);
    await started.done;
    retryAt.delete(key);
    // Only now: a scan that a restart cut off is done again.
    if (due) saveSecurityCheckState(projectId, { scannedAt: now, deploymentId: due.deploymentId });
  }

  let running: Promise<void> | null = null;
  return {
    /** Joins a look that is still going. Never rejects. */
    tick() {
      running ??= (async () => {
        for (const { orgId, handle } of deps.orgs()) {
          if (!handle) continue;
          for (const { id } of deps.projectsIn(orgId).filter((p) => p.autonomy)) {
            await runInOrg({ orgId, handle }, () => check(orgId, id)).catch((err: unknown) =>
              console.error(`[security-checks] ${id}:`, err),
            );
          }
        }
      })()
        .catch((err: unknown) => console.error('[security-checks] the look failed:', err))
        .finally(() => {
          running = null;
        });
      return running;
    },
  };
}
