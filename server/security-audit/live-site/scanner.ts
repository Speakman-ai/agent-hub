/**
 * The Live site category: checks the public address of an app Agent Hub hosts. Only a
 * project created with the self-running option has one.
 *
 * It asks only the addresses the Hub has stored for the project: the built-in one and a
 * custom domain that is live. Which routes need signing in comes from the feature map on
 * the default branch, and only as paths on those addresses.
 */
import config from '../../config.js';
import { FEATURE_MAP_RELATIVE_PATH, parseFeatureMap } from '../../feature-map.js';
import {
  gitHostRepoPath,
  hostedRepoDefaultBranch,
  hostedRepoExists,
} from '../../git-host/repo-store.js';
import { blobExistsAtCommit, git, revParse } from '../../native-pr/git-read.js';
import { getActiveOrgId } from '../../orgs.js';
import { publicUrlOf, servedNames } from '../../preview/production-domains.js';
import { getAddressLabel } from '../../preview/production-domains-store.js';
import { publicEdge } from '../../preview/production-edge-settings.js';
import type { Scanner } from '../scan-types.js';
import { checkLiveSite } from './check.js';
import { liveSiteTransport } from './transport.js';

export const LIVE_SITE_SCANNER = 'live-site';

/** The addresses of a project's app, where visitors end up first. */
export function liveSiteOrigins(projectId: string, orgId = getActiveOrgId()): string[] {
  const main = publicUrlOf(projectId, orgId);
  const key = { orgId, projectId };
  const edge = publicEdge();
  const label = getAddressLabel(key);
  if (!main || !edge || !label) return [];
  const builtIn = `https://${label}.${edge.appsBase}`;
  return servedNames(key).primary ? [main, builtIn] : [main];
}

/** Null when the map cannot be read, which is not the same as one that names no route. */
export async function signInRoutesOf(projectId: string): Promise<string[] | null> {
  if (!hostedRepoExists(projectId, config.dataDir)) return null;
  const repo = gitHostRepoPath(projectId, config.dataDir);
  const branch = await hostedRepoDefaultBranch(projectId, config.dataDir);
  const commit = branch && (await revParse(repo, branch));
  if (!commit) return null;
  if (!(await blobExistsAtCommit(repo, commit, FEATURE_MAP_RELATIVE_PATH))) return [];
  const parsed = parseFeatureMap(
    await git(repo, ['show', `${commit}:${FEATURE_MAP_RELATIVE_PATH}`]),
  );
  if (!parsed.ok) return null;
  return parsed.map.features.flatMap((f) => (f.requiresSignIn && f.route ? [f.route] : []));
}

export interface LiveSiteScannerDeps {
  origins?: typeof liveSiteOrigins;
  signInRoutes?: typeof signInRoutesOf;
  pauseMs?: number;
}

export function createLiveSiteScanner(deps: LiveSiteScannerDeps = {}): Scanner {
  return {
    category: 'live_site',
    scanner: LIVE_SITE_SCANNER,
    async run({ projectId }) {
      const origins = (deps.origins ?? liveSiteOrigins)(projectId);
      if (origins.length === 0) {
        return { findings: [], unavailable: 'The app has no public address yet' };
      }
      const routes = await (deps.signInRoutes ?? signInRoutesOf)(projectId).catch(() => null);
      const result = await checkLiveSite(
        { origins, signInRoutes: routes ?? [] },
        { transport: liveSiteTransport(), ...(deps.pauseMs !== undefined && deps) },
      );
      if (routes) return result;
      const reason = `${FEATURE_MAP_RELATIVE_PATH} could not be read`;
      const unread = ['data-without-sign-in', 'page-without-sign-in'].map((ruleId) => ({
        ...{ ruleId, reason },
      }));
      return { ...result, notEvaluated: [...(result.notEvaluated ?? []), ...unread] };
    },
  };
}
