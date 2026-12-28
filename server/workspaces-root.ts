/** Where session clones, Finalize checkouts and PR environment checkouts live. */
import { homedir } from 'os';
import path from 'path';
import { secondaryHubReason } from './second-hub.js';

/**
 * A second Hub keeps them in its own data folder: the home folder it would use
 * otherwise is the live Hub's.
 */
export function resolveWorkspacesRoot(
  env: Record<string, string | undefined> = process.env,
  secondary: string | null = secondaryHubReason(env),
): string {
  const home = path.join(homedir(), '.agent-hub');
  if (!secondary) return path.join(home, 'workspaces');
  return path.join(env.AGENT_HUB_DATA_DIR?.trim() || path.join(home, 'data'), 'workspaces');
}

export const WORKSPACES_ROOT: string = resolveWorkspacesRoot();
