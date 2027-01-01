/**
 * Sections of a project's settings page and their route form:
 * `project-settings:<projectId>` opens the first section,
 * `project-settings:<projectId>:<section>` opens a named one.
 */
export const PROJECT_SETTINGS_SECTIONS = [
  { key: 'session-setup', label: 'Session setup' },
  { key: 'autonomy', label: 'Autonomy' },
  { key: 'goals', label: 'Goals' },
  { key: 'setup', label: 'Setup' },
  { key: 'database', label: 'Database' },
  { key: 'domain', label: 'Web address' },
  { key: 'email', label: 'Email' },
  { key: 'billing', label: 'Payments' },
  { key: 'optimization', label: 'Optimization' },
  { key: 'secrets', label: 'Secrets' },
  { key: 'members', label: 'Members' },
  { key: 'alerts', label: 'Alerts' },
  { key: 'signals', label: 'Production signals' },
  { key: 'feature-map', label: 'Feature Map' },
  { key: 'rules', label: 'Rules' },
  { key: 'git', label: 'Git' },
  { key: 'other', label: 'Other' },
] as const;

export type ProjectSettingsSection = (typeof PROJECT_SETTINGS_SECTIONS)[number]['key'];

export const DEFAULT_PROJECT_SETTINGS_SECTION: ProjectSettingsSection = 'session-setup';

/** Only on a project created with the self-running option; on any other nothing may hint at them. */
const SELF_RUNNING_SECTIONS: readonly string[] = [
  'autonomy',
  'goals',
  'setup',
  'database',
  'domain',
  'email',
  'billing',
];

/** The sections this project has. */
export function projectSettingsSectionsFor(project: { autonomy?: unknown } | null | undefined) {
  return PROJECT_SETTINGS_SECTIONS.filter(
    (s) => !SELF_RUNNING_SECTIONS.includes(s.key) || !!project?.autonomy,
  );
}

const VIEW_HEAD = 'project-settings:';

export function isProjectSettingsSection(value: unknown): value is ProjectSettingsSection {
  return PROJECT_SETTINGS_SECTIONS.some((s) => s.key === value);
}

/** Null when `view` is not a project settings route. Unknown sections fall back to the default. */
export function parseProjectSettingsView(
  view: string,
): { projectId: string; section: ProjectSettingsSection } | null {
  if (!view.startsWith(VIEW_HEAD)) return null;
  const rest = view.slice(VIEW_HEAD.length);
  const colon = rest.indexOf(':');
  const projectId = colon === -1 ? rest : rest.slice(0, colon);
  if (!projectId) return null;
  const raw = colon === -1 ? '' : rest.slice(colon + 1);
  return {
    projectId,
    section: isProjectSettingsSection(raw) ? raw : DEFAULT_PROJECT_SETTINGS_SECTION,
  };
}

export function projectSettingsView(projectId: string, section?: ProjectSettingsSection): string {
  return section && section !== DEFAULT_PROJECT_SETTINGS_SECTION
    ? `${VIEW_HEAD}${projectId}:${section}`
    : `${VIEW_HEAD}${projectId}`;
}
