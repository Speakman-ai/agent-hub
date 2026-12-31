/**
 * What New Project may offer: whether a launch can reach a live app on this Hub, the
 * sizes an app can have, and what a self-running project always asks a person about.
 */
import { describeAlwaysAsk } from './always-ask-kinds.js';
import { launchPlatform } from './launch-run-platform.js';
import {
  DEFAULT_PRODUCTION_APP_SIZE,
  fitsIn,
  listProductionAppSizes,
} from './preview/production-app-size.js';
import { productionDatabaseSettings } from './preview/production-database-settings.js';
import { publicEdge } from './preview/production-edge-settings.js';
import { buildsPossible } from './preview/production-environment.js';
import { productionPoolSettings } from './preview/production-pool-settings.js';
import { autonomyForNewProject } from './project-autonomy.js';
import { secondaryHubReason } from './second-hub.js';
import type { LaunchOptionsWire } from '../shared/utils/launchChoice.js';

/** Why a launch cannot end in a live app here, or null when it can. */
export function launchUnavailableReason(): string | null {
  // A second Hub hosts nothing. It shows what the Hub its data is from offers, so that
  // the choice can be tried there.
  if (secondaryHubReason()) {
    return publicEdge() ? null : 'The public addresses of apps are not set up on this Hub.';
  }
  const problem = launchPlatform.hostingProblem();
  if (problem) return problem;
  if (!productionDatabaseSettings().enabled) {
    return 'The database service for apps is not set up on this Hub.';
  }
  return buildsPossible()
    ? null
    : 'Building apps needs the runner fleet, its worktree bucket and the artifacts bucket of this Hub.';
}

export function launchOptions(): LaunchOptionsWire {
  const reason = launchUnavailableReason();
  const host = productionPoolSettings().cloud?.host;
  return {
    available: reason === null,
    reason,
    // One larger than a host of this Hub could never be started.
    sizes: listProductionAppSizes().filter((size) => !host || fitsIn(size, host)),
    defaultSize: DEFAULT_PRODUCTION_APP_SIZE,
    alwaysAsk: describeAlwaysAsk(autonomyForNewProject({}, null)!)
      .filter((kind) => kind.asks)
      .map(({ kind, label, description }) => ({ kind, label, description })),
  };
}
