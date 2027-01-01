/**
 * Looks at the live site of each self-running project once after every production deploy
 * that proved healthy, in every organization, and keeps what it saw
 * (`outreach-site-checks` in `hub-jobs.ts`, which a second Hub does not run).
 *
 * It shares how a site is asked and which addresses are asked with the security check of
 * the live site. It is a job of its own because that one follows the security schedule,
 * which a person can turn off, and keeps findings, which this has none of.
 *
 * What it saw counts only for the version that gave every answer. While visitors are being
 * moved to another one it does not ask, and a look during which that began is thrown away
 * and made again once it is over (`servingVersion`).
 *
 * It changes nothing but its record and its card: a deploy is never rolled back and no work
 * is paused. A pause or a cap does not hold it, since it costs no model run. It stops while
 * the option is off.
 */
import { currentDbHandle, getDb } from './db.js';
import { getDeployment } from './deploy/deployment-store.js';
import { FEATURE_MAP_RELATIVE_PATH, parseFeatureMap } from './feature-map.js';
import { worktreeGitRunner } from './finalize/base-drift.js';
import { defaultBranchCommit } from './finalize/qa-setup.js';
import { runInOrg } from './org-context.js';
import type { OrgDatabase } from './org-databases.js';
import { outreachLeftOut } from './outreach-baseline.js';
import { syncOutreachCard } from './outreach-site-card.js';
import {
  SiteVersionChanged,
  checkOutreachSite,
  type OutreachSiteTarget,
} from './outreach-site-check.js';
import {
  decidedFaults,
  readSiteCheck,
  saveSiteCheck,
  undecidedItems,
  unresolvedFaults,
  type SiteCheckResult,
} from './outreach-site-store.js';
import { getActiveOrgId } from './orgs.js';
import { getCurrentInstanceId, getInstance } from './preview/production-environment-store.js';
import { getRelease, listOpenReleases } from './preview/production-release-store.js';
import { liveSiteOrigins } from './security-audit/live-site/scanner.js';
import { liveSiteTransport } from './security-audit/live-site/transport.js';
import { verifiedDeployment } from './security-checks.js';
import { liveVersion, sqlMs } from './security-live-version.js';
import type { BroadcastFn, Project } from './types.js';

export const OUTREACH_CHECKS_CRON = '* * * * *';
/** After a site that did not answer. */
export const OUTREACH_RETRY_MS = 15 * 60_000;
/** Looks thrown away for one deployment before the next one waits as long as that. */
export const OUTREACH_QUICK_RETRIES = 3;

/**
 * The verified deployment all visitors get now, and a key that is another one as soon as
 * something else answers them. Null while that is not certain: the environment still names
 * the deployment before when its successor gets the visitors, or is taken back.
 */
export function servingVersion(projectId: string): { deploymentId: string; key: string } | null {
  const deploymentId = verifiedDeployment(projectId);
  const ref = deploymentId && getDeployment(deploymentId)?.ref;
  const live = liveVersion(projectId);
  if (!ref || live?.ref !== ref) return null;
  // A person may have started the same version again, which is no deployment of its own.
  if (live.deploymentId !== deploymentId && live.deploymentId !== null) return null;
  const moving = listOpenReleases(projectId).some(
    (r) => r.switchStartedAt !== null && r.switchedAt === null && r.undoneAt === null,
  );
  if (moving) return null;
  // Deployed by steps of its own, so the Hub runs nothing of it.
  if (!getRelease(deploymentId)?.instanceId) return { deploymentId, key: deploymentId };
  const id = getCurrentInstanceId(getActiveOrgId(), projectId);
  const instance = id ? getInstance(id) : null;
  // It is down, or on its way to another host.
  if (instance?.state !== 'live' || instance.stopRequestedAt !== null) return null;
  const { hostInstanceId, liveSince } = instance;
  return { deploymentId, key: [deploymentId, id, hostInstanceId, liveSince].join(' ') };
}

export interface OutreachChecksDeps {
  broadcast: BroadcastFn;
  orgs: () => OrgDatabase[];
  /** The stored projects of any organization. */
  projectsIn: (orgId: string) => readonly Project[];
  now?: () => number;
  pauseMs?: number;
  origins?: typeof liveSiteOrigins;
  features?: typeof featuresOf;
}

/**
 * The app's feature map in the version visitors get, which a newer merge may have left behind.
 * Empty without one, null when it is unreadable. Throws when the commit is not in the repository.
 */
export async function featuresOf(
  project: Project,
  ref: string,
): Promise<OutreachSiteTarget['features']> {
  const repo = await defaultBranchCommit(project);
  if (!repo || ref.startsWith('-')) return null;
  const git = worktreeGitRunner(repo.repoPath);
  const file = FEATURE_MAP_RELATIVE_PATH;
  const listed = await git(['ls-tree', '--name-only', ref, '--', file]);
  if (!listed.trim()) return [];
  const parsed = parseFeatureMap(await git(['show', `${ref}:${file}`]));
  return parsed.ok ? parsed.map.features : null;
}

/** Keep what a check saw after a deployment, and bring the card in line with it. */
export function recordSiteCheck(
  project: Project,
  seen: { deploymentId: string; origin: string; result: SiteCheckResult; now: number },
): { cardChanged: boolean } {
  const db = getDb();
  const { deploymentId, origin, result, now } = seen;
  return db
    .transaction(() => {
      const before = readSiteCheck(db, project.id);
      const faults = unresolvedFaults(before?.faults ?? [], result);
      const decided = new Set(decidedFaults(result).map((f) => f.code));
      const deployment = getDeployment(deploymentId);
      const card = syncOutreachCard(project, before, {
        ...{ faults, decided, origin, deploymentId },
        deployedAt: deployment ? sqlMs(deployment.created_at) : now,
      });
      saveSiteCheck(db, project.id, {
        ...{ cardId: card.cardId, cardFaults: card.cardFaults, cardBody: card.cardBody },
        ...{ deploymentId, checkedAt: now, faults },
        unknown: undecidedItems(before, result, deploymentId),
      });
      return {
        cardChanged:
          card.cardId !== (before?.cardId ?? null) ||
          card.cardFaults !== (before?.cardFaults ?? null),
      };
    })
    .immediate();
}

export function createOutreachSiteChecks(deps: OutreachChecksDeps): { tick: () => Promise<void> } {
  const clock = deps.now ?? (() => Date.now());
  const retryAt = new Map<string, number>();
  const thrownAway = new Map<string, number>();

  async function check(orgId: string, project: Project): Promise<void> {
    const serving = servingVersion(project.id);
    if (!serving) return;
    const { deploymentId } = serving;
    const key = `${orgId}:${project.id}:${deploymentId}`;
    if (clock() < (retryAt.get(key) ?? 0)) return;
    const { db } = currentDbHandle();
    const last = readSiteCheck(db, project.id);
    const silent = Object.values(last?.unknown ?? {}).some((u) => u.retry);
    if (last?.deploymentId === deploymentId && !silent) return;
    const origin = (deps.origins ?? liveSiteOrigins)(project.id, orgId)[0];
    if (!origin) return;
    const leftOut = outreachLeftOut(db, project.id);
    const ref = getDeployment(deploymentId)?.ref;
    const features = ref
      ? await (deps.features ?? featuresOf)(project, ref).catch(() => null)
      : null;
    const transport = liveSiteTransport();
    const assertSame = (): void => {
      if (servingVersion(project.id)?.key !== serving.key) throw new SiteVersionChanged();
    };
    let result: SiteCheckResult;
    try {
      result = await checkOutreachSite(
        { origin, leftOut, features },
        {
          pauseMs: deps.pauseMs,
          transport: {
            get: async (url) => {
              assertSame();
              // Also an address that fails may have failed because of the switch.
              return await transport.get(url).finally(assertSame);
            },
          },
        },
      );
    } catch (err) {
      if (!(err instanceof SiteVersionChanged)) {
        retryAt.set(key, clock() + OUTREACH_RETRY_MS);
        throw err;
      }
      const times = (thrownAway.get(key) ?? 0) + 1;
      thrownAway.set(key, times);
      if (times >= OUTREACH_QUICK_RETRIES) retryAt.set(key, clock() + OUTREACH_RETRY_MS);
      console.warn(`[outreach] visitors of ${project.id} got another version during its check`);
      return;
    }
    retryAt.delete(key);
    thrownAway.delete(key);
    // The option was turned off or the project deleted.
    const current = deps.projectsIn(orgId).find((p) => p.id === project.id);
    if (!current?.autonomy?.enabled) return;
    const noAnswer = Object.values(result).find((v) => v.is === 'undecided' && v.retry);
    if (noAnswer?.is === 'undecided') {
      retryAt.set(key, clock() + OUTREACH_RETRY_MS);
      console.warn(`[outreach] ${project.id} could not be checked in full: ${noAnswer.reason}`);
    }
    const { cardChanged } = recordSiteCheck(current, {
      ...{ deploymentId, origin, result, now: clock() },
    });
    if (cardChanged) deps.broadcast({ type: 'kanban_update', projectId: project.id });
  }

  let running: Promise<void> | null = null;
  return {
    /** Joins a look that is still going. Never rejects. */
    tick() {
      running ??= (async () => {
        for (const { orgId, handle } of deps.orgs()) {
          if (!handle) continue;
          for (const project of deps.projectsIn(orgId).filter((p) => p.autonomy?.enabled)) {
            await runInOrg({ orgId, handle }, () => check(orgId, project)).catch((err: unknown) =>
              console.error(`[outreach] ${project.id}:`, err),
            );
          }
        }
      })()
        .catch((err: unknown) => console.error('[outreach] the look failed:', err))
        .finally(() => {
          running = null;
        });
      return running;
    },
  };
}
