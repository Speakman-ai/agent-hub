/**
 * Bind address for the bundled server, from the network access setting.
 *
 * Electron decides the upgrade default because it runs before the server
 * opens its database: at this point an existing `agent-hub.db` really means
 * an install from before the setting existed, which was reachable from the
 * network and keeps that (now behind pairing) with a one-time notice.
 *
 * The server applies the same bind rule itself (`resolveLocalBindHost`);
 * passing AGENT_HUB_HOST keeps the spawn env and the server log in agreement.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  LOCAL_NETWORK_SETTINGS_FILE,
  defaultLocalNetworkSettings,
  parseLocalNetworkSettings,
  resolveLocalBindHost,
} from '../shared/utils/localNetwork.js';

/** Write the settings file on first launch after install or upgrade; return the network access flag. */
export function ensureDesktopNetworkSettings(dataDir: string): boolean {
  const file = path.join(dataDir, LOCAL_NETWORK_SETTINGS_FILE);
  if (!existsSync(file)) {
    const initial = defaultLocalNetworkSettings({
      existingInstall: existsSync(path.join(dataDir, 'agent-hub.db')),
    });
    try {
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(file, `${JSON.stringify(initial, null, 2)}\n`, { mode: 0o600 });
    } catch {
      return false;
    }
    return initial.networkAccess;
  }
  try {
    return parseLocalNetworkSettings(JSON.parse(readFileSync(file, 'utf8'))).networkAccess;
  } catch {
    return false;
  }
}

export function desktopServerHost(dataDir: string, envHost: string | undefined): string {
  return resolveLocalBindHost({
    localMode: true,
    networkAccess: ensureDesktopNetworkSettings(dataDir),
    configuredHost: envHost,
  });
}
