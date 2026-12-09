/**
 * What the drawer shows below its header. It follows the screen as the web
 * sidebar does: Hub screens list the personal destinations (Server Agent,
 * Chat, Todos, …), Chat lists sessions, Code shows the session's code panel
 * (or asks for a session), Board shows the board panel. Every other screen
 * keeps the sessions list.
 */
export type DrawerContentKind = 'hub' | 'sessions' | 'code-changes' | 'code-pick' | 'board';

const BOARD_ROUTES = new Set(['Kanban', 'Epics', 'EpicDetail']);

/** The Hub screen and the retired screens that now open one of its panes. */
const HUB_ROUTES = new Set([
  'Hub',
  'Home',
  'Dashboard',
  'Todos',
  'Calendar',
  'Gmail',
  'SupportOverview',
]);

export function isHubDrawerRoute(routeName: string | undefined): boolean {
  return !!routeName && HUB_ROUTES.has(routeName);
}

export function drawerContentFor(
  routeName: string | undefined,
  params: Record<string, unknown> | undefined,
): DrawerContentKind {
  if (isHubDrawerRoute(routeName)) return 'hub';
  if (routeName === 'SessionChanges' || routeName === 'SessionFile')
    return params?.sessionId ? 'code-changes' : 'code-pick';
  if (routeName && BOARD_ROUTES.has(routeName)) return 'board';
  return 'sessions';
}
