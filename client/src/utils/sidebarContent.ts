import type { ProjectView } from '@shared/utils/projectDestinations';

/**
 * What the left sidebar shows. It follows the top bar: Hub lists the personal
 * destinations (Server Agent, Chat, Todos, …), Chat lists sessions, Code shows
 * the selected session's Changes, Commits and All files (or asks for a
 * session), Board and the Epics pages show the board panel. Repository is a project page
 * with its own tabs, so it shows no list. Other project pages (Wiki, QA, …) keep the sessions
 * list.
 */
export type SidebarContent = 'hub' | 'sessions' | 'code-changes' | 'code-pick' | 'board' | 'empty';

export function sidebarContentFor({
  view,
  hasCodeSession,
  hubActive = false,
  codeSessionUsesEditorSidebar = false,
}: {
  /** The top bar's view, or `epics` on an Epics page (not in the bar, but it keeps the board panel). */
  view: ProjectView | 'epics' | null;
  /** A session's Code view is on screen (editor or diff viewer). */
  hasCodeSession: boolean;
  /** A Hub pane is on screen. */
  hubActive?: boolean;
  /** The Code view on screen shows the editor's own sidebar (a local session), so the sessions list stays. */
  codeSessionUsesEditorSidebar?: boolean;
}): SidebarContent {
  if (hubActive) return 'hub';
  if (view === 'code') {
    if (!hasCodeSession) return 'code-pick';
    return codeSessionUsesEditorSidebar ? 'sessions' : 'code-changes';
  }
  if (view === 'board' || view === 'epics') return 'board';
  if (view === 'repo') return 'empty';
  return 'sessions';
}
