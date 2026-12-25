/** Settings ownership is shared by web, desktop and mobile navigation. */
export const SETTINGS_SCOPES = [
  { id: 'hub', label: 'Hub admin' },
  { id: 'project', label: 'Project' },
  { id: 'computer', label: 'This computer' },
] as const;
export type SettingsScope = (typeof SETTINGS_SCOPES)[number]['id'];

export const SETTINGS_TAB_SCOPES = {
  general: 'project',
  account: 'project',
  notifications: 'project',
  'browser-profiles': 'project',
  approvals: 'project',
  projects: 'project',
  organization: 'hub',
  'claude-auth': 'hub',
  'global-api-keys': 'hub',
  'global-skills': 'hub',
  github: 'hub',
  usage: 'hub',
  jobs: 'hub',
  'running-environments': 'hub',
  backup: 'hub',
  logs: 'hub',
  orgs: 'computer',
  servers: 'project',
  'remote-hubs': 'computer',
  'network-access': 'computer',
  'ai-providers': 'computer',
  machine: 'computer',
} as const satisfies Record<string, SettingsScope>;

export function settingsTabScope(id: string, desktop = false): SettingsScope {
  if (id === 'account' && desktop) return 'computer';
  return SETTINGS_TAB_SCOPES[id as keyof typeof SETTINGS_TAB_SCOPES];
}

/** A place inside Settings: a tab, and optionally a section on that tab. */
export interface SettingsLocation {
  tab: string;
  section: string | null;
}

/** Personal account connections (Google, GitHub, 1Password, Apple apps). */
export const ACCOUNT_CONNECTIONS: SettingsLocation = { tab: 'account', section: 'connections' };

/** The web view id for Account > Connections (`#/settings:account:connections`). */
export const ACCOUNT_CONNECTIONS_VIEW = `settings:${ACCOUNT_CONNECTIONS.tab}:${ACCOUNT_CONNECTIONS.section}`;

/**
 * Tabs folded into another tab. Old links, bookmarks and OAuth return URLs
 * still name them, so they resolve to the section that holds their content.
 */
const MOVED_SETTINGS_TABS: Record<string, SettingsLocation> = {
  connections: ACCOUNT_CONNECTIONS,
};

/** Resolve a requested tab (and section) to where that content lives now. */
export function resolveSettingsLocation(
  tab: string | null | undefined,
  section: string | null | undefined = null,
): SettingsLocation | null {
  if (!tab) return null;
  const moved = Object.hasOwn(MOVED_SETTINGS_TABS, tab) ? MOVED_SETTINGS_TABS[tab] : null;
  if (moved) return { ...moved };
  return { tab, section: section || null };
}

/**
 * Rewrite a `settings:<tab>[:<section>]` view id so a moved tab lands on its
 * new home. Any other view is returned unchanged.
 */
export function resolveSettingsView(view: string): string {
  if (view !== 'settings' && !view.startsWith('settings:')) return view;
  const [, tab, section] = view.split(':');
  const location = resolveSettingsLocation(tab, section);
  if (!location) return view;
  return location.section
    ? `settings:${location.tab}:${location.section}`
    : `settings:${location.tab}`;
}

/** These fields describe the desktop checkout/link, never the Hub project. */
export const LOCAL_PROJECT_FIELDS = [
  'id',
  'cwd',
  'ahw',
  'remoteLink',
  'orgId',
  'workInPlace',
  'askBeforeCommands',
  'syncDefaultBranch',
] as const;
/**
 * Project sub-paths about this machine's folder. The desktop app serves them
 * itself for a linked project, including after its data moved to the Hub.
 */
export const LOCAL_PROJECT_SUBPATHS: ReadonlySet<string> = new Set(['default-branch-sync']);

export function isLocalProjectPatch(patch: Record<string, unknown>): boolean {
  return Object.keys(patch).some((key) => LOCAL_PROJECT_FIELDS.some((local) => local === key));
}

/** A combined form can edit both the checkout and Hub-owned project settings. */
export async function saveProjectSettings<T>(
  projectId: string,
  patch: Record<string, unknown>,
  save: (path: string, body: Record<string, unknown>) => Promise<T>,
): Promise<T> {
  const local: Record<string, unknown> = {};
  const settings: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    (isLocalProjectPatch({ [key]: value }) ? local : settings)[key] = value;
  }
  const base = `/projects/${encodeURIComponent(projectId)}`;
  let result: T | undefined;
  if (Object.keys(settings).length || !Object.keys(local).length) {
    result = await save(`${base}/settings`, settings);
  }
  if (Object.keys(local).length) {
    const localResult = await save(base, local);
    if (result && typeof result === 'object' && localResult && typeof localResult === 'object') {
      const combined = { ...result } as Record<string, unknown>;
      for (const key of LOCAL_PROJECT_FIELDS) {
        if (Object.hasOwn(localResult, key))
          combined[key] = (localResult as Record<string, unknown>)[key];
        else delete combined[key];
      }
      result = combined as T;
    } else result = localResult;
  }
  return result!;
}
