/**
 * What the drawer shows below its header. It follows the Chat | Code | Board
 * tabs as the web sidebar does: Chat lists sessions, Code shows the session's
 * code panel (or asks for a session), Board shows the board panel. Every other
 * screen keeps the sessions list.
 */
export type DrawerContentKind = 'sessions' | 'code-changes' | 'code-pick' | 'board';

const BOARD_ROUTES = new Set(['Kanban', 'Epics', 'EpicDetail']);

export function drawerContentFor(
  routeName: string | undefined,
  params: Record<string, unknown> | undefined,
): DrawerContentKind {
  if (routeName === 'SessionChanges' || routeName === 'SessionFile')
    return params?.sessionId ? 'code-changes' : 'code-pick';
  if (routeName && BOARD_ROUTES.has(routeName)) return 'board';
  return 'sessions';
}
