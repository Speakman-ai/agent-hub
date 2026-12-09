/**
 * Opens a Hub project once its Hub is usable (after a sign-in, or the reopen
 * of the project a launch fell back from). The window may already show that
 * project without an agent selected, as the start screen does after a
 * fallback with no local project; the project switch does nothing for the
 * shown project, so that case opens its chat directly.
 */
export function openHubProject(
  projectId: string,
  nav: {
    shownProjectId: string | null;
    openChat: (projectId: string) => void;
    switchProject: (projectId: string) => void;
  },
): void {
  if (projectId === nav.shownProjectId) nav.openChat(projectId);
  else nav.switchProject(projectId);
}
