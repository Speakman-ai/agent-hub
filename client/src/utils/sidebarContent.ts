import type { ProjectView } from '@shared/utils/projectDestinations';

/**
 * What the left sidebar shows. It follows the top bar's view switch: Chat lists
 * sessions, Code shows the selected session's Changes, Commits and All files
 * (or asks for a session), Board and Epics show the board panel. Pages reached from More
 * keep the sessions list.
 */
export type SidebarContent = 'sessions' | 'code-changes' | 'code-pick' | 'board';

export function sidebarContentFor({
  view,
  hasCodeSession,
}: {
  view: ProjectView | null;
  /** A session's Code view is on screen (editor or diff viewer). */
  hasCodeSession: boolean;
}): SidebarContent {
  if (view === 'code') return hasCodeSession ? 'code-changes' : 'code-pick';
  if (view === 'board' || view === 'epics') return 'board';
  return 'sessions';
}
