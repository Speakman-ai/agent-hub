/**
 * Tells the user once why a setting from their settings.json has no effect:
 * the Code mode runtime overrides it (see electron/code-server-defaults.ts)
 * and names the overridden keys in ENFORCED_SETTINGS_ENV.
 */
import { ENFORCED_SETTINGS_ENV } from '../../code-mode-editor-protocol.js';

export function overriddenSettings(env: Record<string, string | undefined>): string[] {
  return (env[ENFORCED_SETTINGS_ENV] ?? '')
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean)
    .sort();
}

export function enforcedSettingsMessage(keys: string[]): string {
  const list = keys.join(', ');
  return `Agent Hub keeps ${list} on in Code mode, so the value in your settings.json is not used. The built-in Copilot chat stays off; the agent is in the Agent Hub panel.`;
}

/**
 * Where the notice remembers what it showed. Not globalState: in Code mode
 * that lives in the editor page's browser storage, which starts empty on
 * every start because each server gets a new port.
 */
export interface SeenStore {
  read(): Promise<string | undefined>;
  write(value: string): Promise<void>;
}

/** Shows the notice for a set of keys once per profile; resolves whether it showed. */
export async function noticeEnforcedSettings(
  env: Record<string, string | undefined>,
  seen: SeenStore,
  show: (message: string) => unknown,
): Promise<boolean> {
  const keys = overriddenSettings(env);
  if (!keys.length) return false;
  const id = keys.join(',');
  if ((await seen.read().catch(() => undefined)) === id) return false;
  await seen.write(id).catch(() => {});
  show(enforcedSettingsMessage(keys));
  return true;
}
