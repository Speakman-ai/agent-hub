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
import { getDb } from './db.js';
import { getDeployment } from './deploy/deployment-store.js';
import { FEATURE_MAP_RELATIVE_PATH, parseFeatureMap } from './feature-map.js';
import { worktreeGitRunner } from './finalize/base-drift.js';
import { defaultBranchCommit } from './finalize/qa-setup.js';
import { outreachLeftOut } from './outreach-baseline.js';
import { OUTREACH_CARD } from './outreach-site-card.js';
import { checkOutreachSite, type OutreachSiteTarget } from './outreach-site-check.js';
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
import { syncCheckCard } from './site-check-card.js';
import { createSiteChecks, whileSame, type SiteChecksDeps } from './site-check-watch.js';
import type { Project } from './types.js';

export const OUTREACH_CHECKS_CRON = '* * * * *';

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

export interface OutreachChecksDeps extends SiteChecksDeps {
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
      const card = syncCheckCard(OUTREACH_CARD, project, before, {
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
  return createSiteChecks(deps, {
    label: 'outreach',
    serving: (project) => {
      const serving = servingVersion(project.id);
      return serving && { id: serving.deploymentId, key: serving.key };
    },
    last: (project) => readSiteCheck(getDb(), project.id),
    async look({ project, orgId, id, same }) {
      const origin = (deps.origins ?? liveSiteOrigins)(project.id, orgId)[0];
      if (!origin) return null;
      const leftOut = outreachLeftOut(getDb(), project.id);
      const ref = getDeployment(id)?.ref;
      const features = ref
        ? await (deps.features ?? featuresOf)(project, ref).catch(() => null)
        : null;
      const result = await checkOutreachSite(
        { origin, leftOut, features },
        { pauseMs: deps.pauseMs, transport: whileSame(liveSiteTransport(), same) },
      );
      return {
        result,
        record: (current, now) =>
          recordSiteCheck(current, { deploymentId: id, origin, result, now }),
      };
    },
  });
}
