import { settingsTabScope, SETTINGS_TAB_SCOPES } from '../../../shared/utils/settingsScopes';
/**
 * Settings tab list. Mirrors the web Settings page (`SettingsPage.tsx`
 * SETTINGS_TABS). Per-project items (agents, runners, secrets) live under each
 * project's Settings submenu in the drawer, not here. Mobile adds Notifications
 * (native push) and Servers (org bookmarks), and has no GitHub tab: the web
 * GitHub tab only holds server-wide app config, and the personal GitHub
 * account lives on Connections.
 */
export const SETTINGS_TABS = [
  { id: 'notifications', label: 'Notifications' },
  { id: 'general', label: 'General' },
  { id: 'projects', label: 'Project settings' },
  { id: 'servers', label: 'Servers' },
  { id: 'account', label: 'Account' },
  { id: 'connections', label: 'Connections' },
  { id: 'browser-profiles', label: 'Browser Profiles' },
  { id: 'approvals', label: 'Approvals' },
  { id: 'global-api-keys', label: 'Global API Keys' },
  { id: 'usage', label: 'Usage' },
  { id: 'jobs', label: 'Background Jobs' },
  { id: 'backup', label: 'Backup' },
  { id: 'logs', label: 'Logs' },
] satisfies Array<{ id: keyof typeof SETTINGS_TAB_SCOPES; label: string }>;

/** Route params that open Settings on the Connections tab (connect Google / GitHub). */
export const CONNECTIONS_SETTINGS_PARAMS = { tab: 'connections' } as const;

/** Old tab ids that now live on another tab. */
const TAB_ALIASES: Record<string, string> = {
  orgs: 'servers',
  github: 'connections',
};

/**
 * Normalize a raw `route.params.tab` value to a valid Settings tab id.
 *
 * Mirrors the precedence the Settings screen needs both on first mount and
 * when re-navigated while already mounted (React Navigation keeps the screen
 * alive, so a deep-link such as the dashboard "Account" shortcut must still
 * switch tabs):
 *   1. an exact current tab id wins;
 *   2. a moved tab's alias (`orgs` → `servers`, `github` → `connections`);
 *   3. any other legacy/removed tab id collapses to `general`;
 *   4. anything unknown (or empty) falls back to `general`.
 *
 * @param {string | null | undefined} rawTab
 * @param {readonly string[] | Set<string>} validIds  current tab ids
 * @param {Set<string>} legacyIds                      retired tab ids
 * @returns {string} a valid current tab id
 */
export function normalizeSettingsTab(rawTab: any, validIds: any, legacyIds: any) {
  if (!rawTab) return 'general';
  const isValid =
    validIds instanceof Set
      ? validIds.has(rawTab)
      : Array.isArray(validIds) && validIds.includes(rawTab);
  if (isValid) return rawTab;
  const alias = TAB_ALIASES[rawTab];
  if (alias) return alias;
  if (legacyIds instanceof Set && legacyIds.has(rawTab)) return 'general';
  return 'general';
}

export function visibleSettingsTabs(admin: boolean) {
  return SETTINGS_TABS.filter(
    (tab) =>
      settingsTabScope(tab.id) !== 'computer' && (admin || settingsTabScope(tab.id) !== 'hub'),
  );
}
