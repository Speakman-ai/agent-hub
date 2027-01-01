/**
 * Routes that carry their project in the view string (`qa:<projectId>`). The
 * top bar shows the route's project, so every project page reachable from it
 * must be listed here or by its scoped project state (`wiki` + wikiProjectId).
 */
const PROJECT_ROUTE_HEADS = new Set([
  'kanban',
  'epics',
  'epic',
  'project-agents',
  'project-background-agents',
  'project-settings',
  'runners',
  'stats',
  'costs',
  'sources',
  'outreach',
  'reports',
  'evidence',
  'launch',
  'devserver',
  'aws',
  'infra',
  'skills',
  'qa',
  'logs',
  'signals',
  'rum',
  'repo',
  'code',
]);

export function projectIdFromRoute(view: string): string | null {
  const colon = view.indexOf(':');
  if (colon <= 0 || !PROJECT_ROUTE_HEADS.has(view.slice(0, colon))) return null;
  const rest = view.slice(colon + 1);
  // `epic:<projectId>:<epicId>`, `project-settings:<projectId>:<section>`, `logs:<projectId>:sources`,
  // `reports:<projectId>:<reportId>`
  const hasMore = ['epic:', 'project-settings:', 'logs:', 'reports:'].some((head) =>
    view.startsWith(head),
  );
  return (hasMore ? rest.split(':')[0] : rest) || null;
}

/** Views whose project lives in its own state, set when the page is opened. */
export const SCOPED_PROJECT_VIEWS = [
  'wiki',
  'notes',
  'reviewer',
  'pulls',
  'support',
  'deployments',
  'replays',
  'security',
] as const;

export type ScopedProjectIds = Record<
  (typeof SCOPED_PROJECT_VIEWS)[number],
  string | null | undefined
>;

export function scopedProjectId(view: string, ids: ScopedProjectIds): string | null {
  return (SCOPED_PROJECT_VIEWS as readonly string[]).includes(view)
    ? (ids[view as keyof ScopedProjectIds] ?? null)
    : null;
}
