import type { ProjectView } from '@shared/utils/projectDestinations';

/**
 * What the left sidebar shows. It follows the top bar: Hub lists the personal
 * destinations (Server Agent, Chat, Todos, …), Chat lists sessions, Code shows
 * the selected session's Changes, Commits and All files (or asks for a
 * session), Board and Epics show the board panel. Project pages (Wiki, QA, …) keep
 * the sessions list.
 */
export type SidebarContent = 'hub' | 'sessions' | 'code-changes' | 'code-pick' | 'board';

export function sidebarContentFor({
  view,
  hasCodeSession,
  hubActive = false,
}: {
  view: ProjectView | null;
  /** A session's Code view is on screen (editor or diff viewer). */
  hasCodeSession: boolean;
  /** A Hub pane is on screen. */
  hubActive?: boolean;
}): SidebarContent {
  if (hubActive) return 'hub';
  if (view === 'code') return hasCodeSession ? 'code-changes' : 'code-pick';
  if (view === 'board' || view === 'epics') return 'board';
  return 'sessions';
}
