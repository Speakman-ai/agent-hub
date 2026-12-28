/** Which of the folders named in the database this Hub may change. */
import config from './config.js';
import { isPathInside } from './db-safety.js';
import { secondaryHubReason } from './second-hub.js';
import { WORKSPACES_ROOT } from './workspaces-root.js';

/**
 * Whether this Hub may write to a project's or session's recorded folder. A second
 * Hub on a copied database lists the live Hub's folders, so it changes only what is
 * in its own data, projects and workspaces folders. The live Hub may change all of them.
 */
export function mayChangeRecordedFolder(folder: string): boolean {
  if (!secondaryHubReason()) return true;
  return [config.dataDir, config.projectsDir, WORKSPACES_ROOT].some(
    (dir) => !!dir && isPathInside(folder, dir),
  );
}
