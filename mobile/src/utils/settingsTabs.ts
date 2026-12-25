import {
  ACCOUNT_CONNECTIONS,
  resolveSettingsLocation,
  settingsTabScope,
  SETTINGS_TAB_SCOPES,
} from '../../../shared/utils/settingsScopes';
import {
  RUNNING_ENVIRONMENTS_TAB,
  RUNNING_ENVIRONMENTS_TITLE,
} from '../../../shared/utils/runningEnvironments';
/**
 * Settings tab list. Mirrors the web Settings page (`SettingsPage.tsx`
 * SETTINGS_TABS). Per-project items (agents, runners, secrets) live under each
 * project's Settings submenu in the drawer, not here. Mobile adds Notifications
 * (native push) and Servers (org bookmarks), and has no GitHub tab: the web
 * GitHub tab only holds server-wide app config, and the personal GitHub
 * account lives in Account > Connections.
 */
export const SETTINGS_TABS = [
  { id: 'notifications', label: 'Notifications' },
  { id: 'general', label: 'General' },
  { id: 'projects', label: 'Project settings' },
  { id: 'servers', label: 'Servers' },
  { id: 'account', label: 'Account' },
  { id: 'browser-profiles', label: 'Browser Profiles' },
  { id: 'approvals', label: 'Approvals' },
  { id: 'global-api-keys', label: 'Global API Keys' },
  { id: 'usage', label: 'Usage' },
  { id: 'jobs', label: 'Background Jobs' },
  { id: RUNNING_ENVIRONMENTS_TAB, label: RUNNING_ENVIRONMENTS_TITLE },
  { id: 'backup', label: 'Backup' },
  { id: 'logs', label: 'Logs' },
] satisfies Array<{ id: keyof typeof SETTINGS_TAB_SCOPES; label: string }>;

/** Route params that open Account > Connections (connect Google / GitHub). */
export const CONNECTIONS_SETTINGS_PARAMS = {
  tab: ACCOUNT_CONNECTIONS.tab,
  section: ACCOUNT_CONNECTIONS.section,
} as const;

/** Old tab ids that now live on another tab. */
const TAB_ALIASES: Record<string, string> = {
  orgs: 'servers',
  github: ACCOUNT_CONNECTIONS.tab,
};

/** Old tab ids whose content is now a section of another tab. */
const SECTION_ALIASES: Record<string, string> = {
  github: ACCOUNT_CONNECTIONS.section!,
};

/**
 * The section of the resolved tab a link asked for: an explicit `section`
 * param, or the section a moved tab now lives in (`connections`, `github`).
 */
export function settingsSectionFor(rawTab: any, rawSection: any): string | null {
  if (typeof rawTab !== 'string' || !rawTab) return null;
  if (Object.hasOwn(SECTION_ALIASES, rawTab)) return SECTION_ALIASES[rawTab];
  return resolveSettingsLocation(rawTab, typeof rawSection === 'string' ? rawSection : null)!
    .section;
}

/**
 * Normalize a raw `route.params.tab` value to a valid Settings tab id.
 *
 * Mirrors the precedence the Settings screen needs both on first mount and
 * when re-navigated while already mounted (React Navigation keeps the screen
 * alive, so a deep-link such as the dashboard "Account" shortcut must still
 * switch tabs):
 *   1. an exact current tab id wins;
 *   2. a moved tab's alias (`orgs` → `servers`, `github` and `connections`
 *      → `account`);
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
  const alias = Object.hasOwn(TAB_ALIASES, rawTab) ? TAB_ALIASES[rawTab] : null;
  if (alias) return alias;
  const moved = resolveSettingsLocation(rawTab);
  if (moved && moved.tab !== rawTab) return moved.tab;
  if (legacyIds instanceof Set && legacyIds.has(rawTab)) return 'general';
  return 'general';
}

export function visibleSettingsTabs(admin: boolean) {
  return SETTINGS_TABS.filter(
    (tab) =>
      settingsTabScope(tab.id) !== 'computer' && (admin || settingsTabScope(tab.id) !== 'hub'),
  );
}

/**
 * Scrolls Settings to a section a link asked for. It remembers where the
 * section last laid out, so a request while Account is already mounted (when
 * onLayout will not fire again) scrolls right away, and a request before the
 * section exists scrolls on its first layout. Sections above it load
 * asynchronously and push it down or grow the content, so the request stays
 * active and retries on every change until the person scrolls (`release`).
 */
export function createSectionScroller(scrollTo: (y: number) => void) {
  let pending: string | null = null;
  const positions = new Map<string, number>();
  // scrollTo is only a request: while the content is still short the
  // ScrollView clamps it, so every layout or content size change retries
  // instead of assuming the last offset was reached.
  const follow = () => {
    if (!pending) return;
    const y = positions.get(pending);
    if (y !== undefined) scrollTo(y);
  };
  return {
    request(section: string | null) {
      pending = section;
      follow();
    },
    layout(section: string, y: number) {
      positions.set(section, y);
      follow();
    },
    /** The ScrollView's content size changed (ScrollView onContentSizeChange). */
    contentChanged() {
      follow();
    },
    /** The person scrolled or changed tabs: stop following the section. */
    release() {
      pending = null;
    },
    /** The section unmounted (another tab is showing); forget its position. */
    forget(section: string) {
      positions.delete(section);
    },
  };
}
