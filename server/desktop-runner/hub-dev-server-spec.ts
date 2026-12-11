/**
 * The dev server of a linked project's Hub project, read from the Hub's
 * project settings. The local window can show a Hub session's preview before
 * any turn has sent the spec, and the configured primary port decides which
 * detected port the preview opens.
 */
import type { LocalDevServerSpec } from '../../shared/utils/desktopRunnerProtocol.js';
import type { DevServerConfig } from '../dev-server-config.js';
import { localDevServerSpecFromConfig } from './hub-preview.js';

/** Reads a Hub path as JSON; throws or returns `undefined` when it could not. */
export type HubJsonReader = (path: string) => Promise<unknown>;

/**
 * Null when the Hub project has no dev server, undefined when the Hub could
 * not be asked (offline, signed out, not found), so the caller asks again.
 */
export async function hubDevServerSpecOf(
  remoteProjectId: string | null | undefined,
  readJson: HubJsonReader,
): Promise<LocalDevServerSpec | null | undefined> {
  if (!remoteProjectId) return undefined;
  let body: unknown;
  try {
    body = await readJson(`/api/projects/${encodeURIComponent(remoteProjectId)}`);
  } catch {
    return undefined;
  }
  if (!body || typeof body !== 'object') return undefined;
  const prEnv = (body as { prEnv?: { devServer?: Partial<DevServerConfig> | null } | null }).prEnv;
  return localDevServerSpecFromConfig(prEnv?.devServer ?? null);
}
